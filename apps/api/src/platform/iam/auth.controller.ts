import { Body, Controller, Get, Headers, HttpCode, Inject, Post, Res } from '@nestjs/common';
import { z } from 'zod';
import { ENV, type Env } from '../config/env.js';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';
import { AppError } from '../errors/app-error.js';
import { parse } from '../http/validation.js';
import { AccessService } from './access.service.js';
import { AuthService, DEVICE_TOKEN_HEADER } from './auth.service.js';
import { AllowMfaPending, Public } from './permissions.decorator.js';
import {
  clearRefreshCookie,
  type CookieResponse,
  readCookie,
  refreshTokenFrom,
  STAFF_REFRESH_COOKIE,
  assertCsrfHeader,
  CSRF_HEADER,
  withRefreshCookie,
} from './session-cookie.js';

const Login = z.object({
  email: z.email(),
  password: z.string().min(1),
  totp: z
    .string()
    .regex(/^\d{6}$/)
    .optional(),
});
const MfaCode = z.object({ code: z.string().regex(/^\d{6}$/) });
const Pin = z.string().regex(/^\d{6}$/, 'PIN must be 6 digits');
/** Staff PIN sign-in on a registered device: the staff member picked on the till (userId) or their email. */
const PinLogin = z.union([
  z.object({ userId: z.uuid(), pin: Pin }).strict(),
  z.object({ email: z.email(), pin: Pin }).strict(),
]);
const SetPin = z.object({ currentPassword: z.string().min(1), pin: Pin });

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Db) private readonly db: Db,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** The refresh token goes into the httpOnly cookie, never into the JSON body (spec §7.7, SECURITY_REVIEW M2). */
  private cookie<T extends { refreshToken?: string }>(res: CookieResponse, pair: T) {
    return withRefreshCookie(
      res,
      STAFF_REFRESH_COOKIE,
      this.env.REFRESH_TOKEN_TTL_HOURS * 3600,
      this.env,
      pair,
    );
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(@Body() body: unknown, @Res({ passthrough: true }) res: CookieResponse) {
    const b = parse(Login, body);
    return this.cookie(res, await this.auth.login(b.email, b.password, b.totp));
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  /** Cookie-authenticated: needs the `X-Requested-With` header (CSRF) besides SameSite=Strict. */
  async refresh(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: CookieResponse,
  ) {
    const token = refreshTokenFrom(headers, STAFF_REFRESH_COOKIE);
    return this.cookie(res, await this.auth.refresh(token, headers[DEVICE_TOKEN_HEADER]));
  }

  /** Staff PIN login (spec §7.7, §13.2): needs `X-Device-Token` of a registered, non-revoked store device. */
  @Public()
  @Post('pin-login')
  @HttpCode(200)
  async pinLogin(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: CookieResponse,
    @Headers(DEVICE_TOKEN_HEADER) device?: string,
  ) {
    const b = parse(PinLogin, body);
    const who = 'userId' in b ? { userId: b.userId } : { email: b.email };
    return this.cookie(res, await this.auth.pinLogin(device, who, b.pin));
  }

  /** The staff picker on the till: who can sign in with a PIN on this device. */
  @Public()
  @Get('pin-login/staff')
  pinStaff(@Headers(DEVICE_TOKEN_HEADER) device?: string) {
    return this.auth.pinStaff(device);
  }

  /** Set or change my own PIN (password session only, with the current password). */
  @Post('pin')
  @HttpCode(204)
  async setPin(@Body() body: unknown) {
    const a = RequestContext.actor();
    if (a.type !== 'user') throw AppError.unauthorized();
    const b = parse(SetPin, body);
    await this.auth.setOwnPin(a.id, b.currentPassword, b.pin);
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  /** Revokes the cookie's refresh token and clears the cookie. Needs the CSRF header, like refresh. */
  async logout(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: CookieResponse,
  ) {
    assertCsrfHeader(headers[CSRF_HEADER]);
    const token = readCookie(headers.cookie, STAFF_REFRESH_COOKIE.name);
    if (token) await this.auth.logout(token);
    clearRefreshCookie(res, STAFF_REFRESH_COOKIE, this.env);
  }

  @AllowMfaPending()
  @Get('me')
  async me() {
    const actor = RequestContext.actor();
    if (actor.type !== 'user') throw AppError.unauthorized();
    const user = await this.db.one(
      `SELECT id, email, display_name AS "displayName", user_type AS "userType", mfa_required AS "mfaRequired",
              mfa_enrolled AS "mfaEnrolled", pin_hash IS NOT NULL AS "pinSet", pin_locked_at IS NOT NULL AS "pinLocked"
       FROM iam."user" WHERE id = $1`,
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
    return {
      ...user,
      roles,
      permissions: await this.access.permissionCodes(actor.id),
      deviceId: RequestContext.current().deviceId ?? null,
    };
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
  async confirm(@Body() body: unknown, @Res({ passthrough: true }) res: CookieResponse) {
    const a = RequestContext.actor();
    if (a.type !== 'user') throw AppError.unauthorized();
    return this.cookie(res, await this.auth.confirmMfa(a.id, parse(MfaCode, body).code));
  }
}
