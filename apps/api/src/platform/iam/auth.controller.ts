import { Body, Controller, Get, HttpCode, Inject, Post } from '@nestjs/common';
import { z } from 'zod';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';
import { AppError } from '../errors/app-error.js';
import { parse } from '../http/validation.js';
import { AccessService } from './access.service.js';
import { AuthService } from './auth.service.js';
import { AllowMfaPending, Public } from './permissions.decorator.js';

const Login = z.object({
  email: z.email(),
  password: z.string().min(1),
  totp: z
    .string()
    .regex(/^\d{6}$/)
    .optional(),
});
const Refresh = z.object({ refreshToken: z.string().min(20) });
const MfaCode = z.object({ code: z.string().regex(/^\d{6}$/) });

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Db) private readonly db: Db,
  ) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  login(@Body() body: unknown) {
    const b = parse(Login, body);
    return this.auth.login(b.email, b.password, b.totp);
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  refresh(@Body() body: unknown) {
    return this.auth.refresh(parse(Refresh, body).refreshToken);
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  async logout(@Body() body: unknown) {
    await this.auth.logout(parse(Refresh, body).refreshToken);
  }

  @AllowMfaPending()
  @Get('me')
  async me() {
    const actor = RequestContext.actor();
    if (actor.type !== 'user') throw AppError.unauthorized();
    const user = await this.db.one(
      `SELECT id, email, display_name AS "displayName", user_type AS "userType", mfa_required AS "mfaRequired",
              mfa_enrolled AS "mfaEnrolled" FROM iam."user" WHERE id = $1`,
      [actor.id],
    );
    const roles = await this.db.query(
      `SELECT r.code AS role, ra.scope_type AS "scopeType", ra.scope_id AS "scopeId",
              coalesce(le.code, l.code) AS "scopeCode"
       FROM iam.role_assignment ra JOIN iam.role r ON r.id = ra.role_id
       LEFT JOIN org.legal_entity le ON ra.scope_type = 'legal_entity' AND le.id = ra.scope_id
       LEFT JOIN org.location l ON ra.scope_type = 'location' AND l.id = ra.scope_id
       WHERE ra.user_id = $1 ORDER BY r.code`,
      [actor.id],
    );
    return { ...user, roles, permissions: await this.access.permissionCodes(actor.id) };
  }

  @AllowMfaPending()
  @Post('mfa/enrol')
  @HttpCode(200)
  enrol() {
    const a = RequestContext.actor();
    if (a.type !== 'user') throw AppError.unauthorized();
    return this.auth.beginMfa(a.id, a.email);
  }

  @AllowMfaPending()
  @Post('mfa/confirm')
  @HttpCode(200)
  confirm(@Body() body: unknown) {
    const a = RequestContext.actor();
    if (a.type !== 'user') throw AppError.unauthorized();
    return this.auth.confirmMfa(a.id, parse(MfaCode, body).code);
  }
}
