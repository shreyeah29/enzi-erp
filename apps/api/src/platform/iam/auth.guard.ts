import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';
import { AppError } from '../errors/app-error.js';
import { AccessService } from './access.service.js';
import { AuthService } from './auth.service.js';
import { ALLOW_MFA_PENDING_KEY, PERMISSION_KEY, PUBLIC_KEY } from './permissions.decorator.js';

interface Req {
  headers: Record<string, string | string[] | undefined>;
}

/** Global guard: authenticates the bearer token and checks @RequirePermission (any scope). */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Db) private readonly db: Db,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;
    const req = context.switchToHttp().getRequest<Req>();
    const header = req.headers.authorization;
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!token) throw AppError.unauthorized();
    const claims = await this.auth.verifyAccess(token);
    const user = await this.db.one<{ status: string; mfa_required: boolean; mfa_enrolled: boolean }>(
      `SELECT status, mfa_required, mfa_enrolled FROM iam."user" WHERE id = $1`,
      [claims.sub],
    );
    if (!user || user.status !== 'active')
      throw AppError.unauthorized('Account is not active', 'ACCOUNT_INACTIVE');
    const ctx = RequestContext.current();
    // A PIN session is bound to its device: every request must carry that device's token, still active (§7.7).
    if (claims.dev) {
      await this.auth.assertSameDevice(claims.dev, req.headers['x-device-token']);
      ctx.deviceId = claims.dev;
    }
    ctx.actor = { type: 'user', id: claims.sub, email: claims.email, mfa: claims.mfa };
    const mfaPendingOk = this.reflector.getAllAndOverride<boolean>(ALLOW_MFA_PENDING_KEY, targets);
    if (user.mfa_required && !claims.mfa && !mfaPendingOk) {
      throw AppError.forbidden('MFA_ENROLMENT_REQUIRED', 'Set up two-factor authentication to continue');
    }
    const perms = this.reflector.getAllAndOverride<string[]>(PERMISSION_KEY, targets);
    if (perms?.length) {
      for (const p of perms) if (await this.access.canAnywhere(p)) return true;
      await this.access.assert(perms[0]!); // audits the denial and throws 403
    }
    return true;
  }
}
