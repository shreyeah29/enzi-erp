import { hash, verify } from '@node-rs/argon2';
import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { jwtVerify, SignJWT } from 'jose';
import { AuditService } from '../audit/audit.service.js';
import { ENV, type Env } from '../config/env.js';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';
import { AppError } from '../errors/app-error.js';
import {
  decrypt,
  encrypt,
  type Keyring,
  keyringFromEnv,
  newTotpSecret,
  randomToken,
  sha256,
  verifyTotp,
} from './crypto.js';

export interface AccessClaims {
  sub: string;
  email: string;
  typ: 'user';
  mfa: boolean; // MFA satisfied (or not required)
  /** Set for a staff PIN session: the registered device the session is bound to (spec §7.7). */
  dev?: string;
}

/** A registered POS device resolved from its `X-Device-Token`. */
export interface DeviceInfo {
  id: string;
  locationId: string;
  deviceType: string;
}

/** Who is signing in with a PIN: the user id (staff picker on the till) or the work email. */
export type PinIdentity = { userId: string; email?: undefined } | { email: string; userId?: undefined };

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  mfaEnrolmentRequired: boolean;
}

interface UserRow {
  id: string;
  email: string;
  password_hash: string | null;
  mfa_secret: string | null;
  mfa_enrolled: boolean;
  mfa_required: boolean;
  status: string;
  failed_logins: number;
}

const MAX_FAILED = 5;
/** Spec §13.2: five failed attempts lock the credential. For the PIN only the PIN is locked, not the account. */
const MAX_PIN_FAILED = 5;
export const DEVICE_TOKEN_HEADER = 'x-device-token';

/** Staff authentication (spec §7.7): argon2id password, TOTP MFA, 15-min access JWT, rotating refresh token. */
@Injectable()
export class AuthService {
  private readonly key: Uint8Array;
  private readonly dataKey: Keyring;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(ENV) private readonly env: Env,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {
    this.key = new TextEncoder().encode(env.JWT_SECRET);
    this.dataKey = keyringFromEnv(env);
  }

  hashPassword(pw: string): Promise<string> {
    return hash(pw, { algorithm: 2 /* argon2id */, memoryCost: 19_456, timeCost: 2, parallelism: 1 });
  }

  async login(email: string, password: string, totpCode?: string): Promise<TokenPair> {
    const u = await this.db.one<UserRow>(
      `SELECT id, email, password_hash, mfa_secret, mfa_enrolled, mfa_required, status, failed_logins
       FROM iam."user" WHERE email = $1`,
      [email],
    );
    const fail = async (
      reason: string,
      code = 'INVALID_CREDENTIALS',
      msg = 'Email or password is incorrect',
    ) => {
      await this.audit.recordDetached({
        action: 'login_failed',
        subjectType: 'iam.user',
        subjectId: u?.id ?? null,
        after: { email, reason },
      });
      throw AppError.unauthorized(msg, code);
    };
    if (!u || !u.password_hash) return fail('unknown user');
    if (u.status === 'locked')
      return fail('locked', 'ACCOUNT_LOCKED', 'Account is locked. Ask an administrator to unlock it.');
    if (u.status !== 'active') return fail(`status ${u.status}`, 'ACCOUNT_INACTIVE', 'Account is not active');
    // A wrong password or a wrong TOTP code both count toward the lockout (SECURITY_REVIEW H3).
    const countFailure = () =>
      this.db.query(
        `UPDATE iam."user" SET failed_logins = failed_logins + 1,
           status = CASE WHEN failed_logins + 1 >= $2 THEN 'locked' ELSE status END WHERE id = $1`,
        [u.id, MAX_FAILED],
      );
    if (!(await verify(u.password_hash, password))) {
      await countFailure();
      return fail('bad password');
    }
    let mfaOk = !u.mfa_required && !u.mfa_enrolled;
    if (u.mfa_enrolled && u.mfa_secret) {
      if (!totpCode) throw AppError.unauthorized('MFA code required', 'MFA_REQUIRED');
      if (!verifyTotp(decrypt(u.mfa_secret, this.dataKey), totpCode)) {
        await countFailure();
        return fail('bad totp', 'MFA_INVALID', 'MFA code is incorrect');
      }
      mfaOk = true;
    }
    await this.db.query(`UPDATE iam."user" SET failed_logins = 0, last_login_at = now() WHERE id = $1`, [
      u.id,
    ]);
    await RequestContext.run(
      { ...RequestContext.current(), actor: { type: 'user', id: u.id, email: u.email, mfa: mfaOk } },
      () => this.audit.record({ action: 'login', subjectType: 'iam.user', subjectId: u.id }),
    );
    return this.issue(u.id, u.email, mfaOk, u.mfa_required && !u.mfa_enrolled);
  }

  private async issue(
    userId: string,
    email: string,
    mfa: boolean,
    enrolmentRequired: boolean,
    deviceId: string | null = null,
  ): Promise<TokenPair> {
    const claims: Omit<AccessClaims, 'sub'> = {
      email,
      typ: 'user',
      mfa,
      ...(deviceId ? { dev: deviceId } : {}),
    };
    const accessToken = await new SignJWT({ ...claims })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime(`${this.env.ACCESS_TOKEN_TTL_SECONDS}s`)
      .sign(this.key);
    const refreshToken = randomToken();
    await this.db.query(
      `INSERT INTO iam.refresh_token (id, user_id, token_hash, expires_at, device_id)
       VALUES ($1,$2,$3, now() + ($4 || ' hours')::interval, $5)`,
      [uuidv7(), userId, sha256(refreshToken), String(this.env.REFRESH_TOKEN_TTL_HOURS), deviceId],
    );
    return {
      accessToken,
      refreshToken,
      expiresIn: this.env.ACCESS_TOKEN_TTL_SECONDS,
      mfaEnrolmentRequired: enrolmentRequired,
    };
  }

  async verifyAccess(token: string): Promise<AccessClaims> {
    try {
      const { payload } = await jwtVerify(token, this.key, { algorithms: ['HS256'] });
      if (payload.typ !== 'user' || typeof payload.sub !== 'string') throw new Error('bad token type');
      return {
        sub: payload.sub,
        email: String(payload.email),
        typ: 'user',
        mfa: payload.mfa === true,
        ...(typeof payload.dev === 'string' ? { dev: payload.dev } : {}),
      };
    } catch {
      throw AppError.unauthorized('Access token is invalid or expired', 'TOKEN_INVALID');
    }
  }

  /** Rotating refresh: the old token is revoked; reuse of a revoked token revokes the whole chain. */
  async refresh(refreshToken: string, deviceToken?: string | string[]): Promise<TokenPair> {
    return this.db.tx(async () => {
      const row = await this.db.one<{
        id: string;
        user_id: string;
        device_id: string | null;
        revoked_at: Date | null;
        expires_at: Date;
        email: string;
        mfa_enrolled: boolean;
        mfa_required: boolean;
        status: string;
      }>(
        `SELECT t.id, t.user_id, t.device_id, t.revoked_at, t.expires_at, u.email, u.mfa_enrolled, u.mfa_required, u.status
         FROM iam.refresh_token t JOIN iam."user" u ON u.id = t.user_id WHERE t.token_hash = $1 FOR UPDATE OF t`,
        [sha256(refreshToken)],
      );
      if (!row) throw AppError.unauthorized('Refresh token is invalid', 'TOKEN_INVALID');
      if (row.revoked_at) {
        // Possible token theft: revoke the whole chain. Detached, so the revocation survives the error's rollback.
        await this.db.detached(() =>
          this.db.query(
            `UPDATE iam.refresh_token SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
            [row.user_id],
          ),
        );
        throw AppError.unauthorized('Refresh token was already used', 'TOKEN_REUSED');
      }
      if (row.expires_at.getTime() < Date.now() || row.status !== 'active')
        throw AppError.unauthorized('Session expired', 'TOKEN_INVALID');
      // A PIN session stays on its device: the refresh must come from that device, still registered (§7.7, §13.2).
      if (row.device_id) await this.assertSameDevice(row.device_id, deviceToken);
      const pair = row.device_id
        ? await this.issue(row.user_id, row.email, true, false, row.device_id)
        : await this.issue(
            row.user_id,
            row.email,
            row.mfa_enrolled || !row.mfa_required,
            row.mfa_required && !row.mfa_enrolled,
          );
      await this.db.query(
        `UPDATE iam.refresh_token SET revoked_at = now(), replaced_by = (SELECT id FROM iam.refresh_token WHERE token_hash = $2) WHERE id = $1`,
        [row.id, sha256(pair.refreshToken)],
      );
      return pair;
    });
  }

  async logout(refreshToken: string): Promise<void> {
    await this.db.query(
      `UPDATE iam.refresh_token SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`,
      [sha256(refreshToken)],
    );
  }

  /** Start MFA enrolment: returns the otpauth URI for an authenticator app. Confirmed by `confirmMfa`. */
  async beginMfa(userId: string, email: string): Promise<{ secret: string; otpauthUri: string }> {
    const secret = newTotpSecret();
    await this.db.query(`UPDATE iam."user" SET mfa_secret = $2, mfa_enrolled = false WHERE id = $1`, [
      userId,
      encrypt(secret, this.dataKey),
    ]);
    const uri = `otpauth://totp/ENZI:${encodeURIComponent(email)}?secret=${secret}&issuer=ENZI&algorithm=SHA1&digits=6&period=30`;
    return { secret, otpauthUri: uri };
  }

  async confirmMfa(userId: string, code: string): Promise<TokenPair> {
    const u = await this.db.one<{ email: string; mfa_secret: string | null }>(
      `SELECT email, mfa_secret FROM iam."user" WHERE id = $1`,
      [userId],
    );
    if (!u?.mfa_secret) throw AppError.rule('MFA_NOT_STARTED', 'Start MFA enrolment first');
    if (!verifyTotp(decrypt(u.mfa_secret, this.dataKey), code))
      throw AppError.rule('MFA_INVALID', 'MFA code is incorrect');
    await this.db.query(`UPDATE iam."user" SET mfa_enrolled = true WHERE id = $1`, [userId]);
    await this.audit.record({
      action: 'update',
      subjectType: 'iam.user',
      subjectId: userId,
      after: { mfa_enrolled: true },
    });
    return this.issue(userId, u.email, true, false);
  }

  // ---------- staff PIN on registered devices (spec §7.7, §10.4 shell, §13.2) ----------

  /** Resolve a registered, non-revoked device from its token. */
  async device(token: string | string[] | undefined): Promise<DeviceInfo> {
    const t = Array.isArray(token) ? token[0] : token;
    if (!t)
      throw AppError.unauthorized('This sign-in works only on a registered store device', 'DEVICE_REQUIRED');
    const d = await this.db.one<{ id: string; location_id: string; device_type: string; status: string }>(
      `SELECT id, location_id, device_type, status FROM iam.device WHERE device_token_hash = $1`,
      [sha256(t)],
    );
    if (!d) throw AppError.unauthorized('This device is not registered', 'DEVICE_NOT_REGISTERED');
    if (d.status !== 'active') throw AppError.unauthorized('This device has been revoked', 'DEVICE_REVOKED');
    return { id: d.id, locationId: d.location_id, deviceType: d.device_type };
  }

  /** A device-bound session is valid only with the same, still active device token. */
  async assertSameDevice(deviceId: string, token: string | string[] | undefined): Promise<void> {
    const d = await this.device(token);
    if (d.id !== deviceId)
      throw AppError.unauthorized('This session belongs to another device', 'DEVICE_MISMATCH');
  }

  /**
   * Does the user hold a current role whose scope covers the location? [ASM §13.2 "the user's scoped store"] A role
   * scoped to the store, to its legal entity, or global covers it.
   */
  private async roleCoversLocation(userId: string, locationId: string): Promise<boolean> {
    const r = await this.db.one(
      `SELECT 1 FROM iam.role_assignment ra JOIN org.location l ON l.id = $2
       WHERE ra.user_id = $1
         AND (ra.valid_from IS NULL OR ra.valid_from <= current_date)
         AND (ra.valid_to IS NULL OR ra.valid_to >= current_date)
         AND (ra.scope_type = 'global'
              OR (ra.scope_type = 'legal_entity' AND ra.scope_id = l.legal_entity_id)
              OR (ra.scope_type = 'location' AND ra.scope_id = l.id))
       LIMIT 1`,
      [userId, locationId],
    );
    return !!r;
  }

  /** Staff who can sign in with a PIN on this device: a PIN is set and a role covers the device's store. */
  async pinStaff(deviceToken: string | string[] | undefined) {
    const d = await this.device(deviceToken);
    return this.db.query<{ userId: string; displayName: string }>(
      `SELECT DISTINCT u.id AS "userId", u.display_name AS "displayName"
       FROM iam."user" u
       JOIN iam.role_assignment ra ON ra.user_id = u.id
       JOIN org.location l ON l.id = $1
       WHERE u.status = 'active' AND u.pin_hash IS NOT NULL AND u.pin_locked_at IS NULL
         AND (ra.valid_from IS NULL OR ra.valid_from <= current_date)
         AND (ra.valid_to IS NULL OR ra.valid_to >= current_date)
         AND (ra.scope_type = 'global'
              OR (ra.scope_type = 'legal_entity' AND ra.scope_id = l.legal_entity_id)
              OR (ra.scope_type = 'location' AND ra.scope_id = l.id))
       ORDER BY "displayName"`,
      [d.locationId],
    );
  }

  /**
   * Check a staff PIN on a registered device. Refused when the device is unregistered or revoked, when no role of the
   * user covers the device's store, or when the PIN is locked. A wrong PIN counts towards the lockout (5 attempts);
   * the counter is written detached so it survives the caller's rollback.
   */
  async verifyPin(
    deviceToken: string | string[] | undefined,
    who: PinIdentity,
    pin: string,
  ): Promise<{ userId: string; email: string; device: DeviceInfo }> {
    const device = await this.device(deviceToken);
    const u = await this.db.one<{
      id: string;
      email: string;
      pin_hash: string | null;
      pin_locked_at: Date | null;
      status: string;
    }>(
      `SELECT id, email, pin_hash, pin_locked_at, status FROM iam."user" WHERE ${who.userId ? 'id = $1::uuid' : 'email = $1'}`,
      [who.userId ?? who.email],
    );
    const fail = async (reason: string, code: string, msg: string, forbidden = false): Promise<never> => {
      await this.audit.recordDetached({
        action: 'login_failed',
        subjectType: 'iam.user',
        subjectId: u?.id ?? null,
        after: { method: 'pin', deviceId: device.id, reason },
      });
      throw forbidden ? AppError.forbidden(code, msg) : AppError.unauthorized(msg, code);
    };
    if (!u || !u.pin_hash) return fail('no pin', 'PIN_INVALID', 'The PIN is not correct');
    if (u.status !== 'active') return fail(`status ${u.status}`, 'ACCOUNT_INACTIVE', 'Account is not active');
    if (u.pin_locked_at)
      return fail('pin locked', 'PIN_LOCKED', 'The PIN is locked after 5 wrong attempts. Set a new PIN.');
    if (!(await this.roleCoversLocation(u.id, device.locationId)))
      return fail('store not in scope', 'PIN_STORE_NOT_ALLOWED', 'You have no role at this store', true);
    if (!/^\d{6}$/.test(pin) || !(await verify(u.pin_hash, pin))) {
      const r = await this.db.detached(() =>
        this.db.one<{ locked: boolean }>(
          `UPDATE iam."user" SET pin_failed_attempts = pin_failed_attempts + 1,
             pin_locked_at = CASE WHEN pin_failed_attempts + 1 >= $2 THEN now() ELSE pin_locked_at END
           WHERE id = $1 RETURNING pin_locked_at IS NOT NULL AS locked`,
          [u.id, MAX_PIN_FAILED],
        ),
      );
      return r?.locked
        ? fail('bad pin, locked', 'PIN_LOCKED', 'The PIN is locked after 5 wrong attempts. Set a new PIN.')
        : fail('bad pin', 'PIN_INVALID', 'The PIN is not correct');
    }
    await this.db.query(`UPDATE iam."user" SET pin_failed_attempts = 0 WHERE id = $1`, [u.id]);
    return { userId: u.id, email: u.email, device };
  }

  /**
   * PIN sign-in on a registered device. The session (access and refresh token) is bound to the device: every request
   * and refresh must carry the same, still active device token. [ASM §7.7] Device possession plus the PIN are the two
   * factors on a till, so a PIN session counts as MFA-satisfied.
   */
  async pinLogin(deviceToken: string | string[] | undefined, who: PinIdentity, pin: string) {
    const v = await this.verifyPin(deviceToken, who, pin);
    await this.db.query(`UPDATE iam."user" SET last_login_at = now() WHERE id = $1`, [v.userId]);
    await RequestContext.run(
      {
        ...RequestContext.current(),
        deviceId: v.device.id,
        actor: { type: 'user', id: v.userId, email: v.email, mfa: true },
      },
      () =>
        this.audit.record({
          action: 'login',
          subjectType: 'iam.user',
          subjectId: v.userId,
          after: { method: 'pin', deviceId: v.device.id },
        }),
    );
    return this.issue(v.userId, v.email, true, false, v.device.id);
  }

  /** Set or reset a PIN (the user, or an IT admin). Clears the PIN lockout. */
  async storePin(userId: string, pin: string): Promise<void> {
    if (!/^\d{6}$/.test(pin)) throw AppError.badRequest('PIN_INVALID', 'PIN must be 6 digits');
    if (/^(\d)\1{5}$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin))
      throw AppError.badRequest('PIN_TOO_SIMPLE', 'Choose a PIN that is not a repeated or sequential number');
    const pinHash = await this.hashPassword(pin);
    const r = await this.db.one(
      `UPDATE iam."user" SET pin_hash = $2, pin_failed_attempts = 0, pin_locked_at = NULL, pin_set_at = now(),
         updated_at = now(), updated_by = $3, row_version = row_version + 1 WHERE id = $1 RETURNING id`,
      [userId, pinHash, RequestContext.userId()],
    );
    if (!r) throw AppError.notFound('User', userId);
  }

  /**
   * The signed-in user sets their own PIN with their current password. Not from a PIN session [ASM]: a PIN must not
   * be able to replace itself on the till.
   */
  async setOwnPin(userId: string, currentPassword: string, pin: string): Promise<void> {
    if (RequestContext.current().deviceId)
      throw AppError.forbidden('PIN_SESSION_NOT_ALLOWED', 'Sign in with your password to change your PIN');
    const u = await this.db.one<{ password_hash: string | null }>(
      `SELECT password_hash FROM iam."user" WHERE id = $1`,
      [userId],
    );
    if (!u?.password_hash || !(await verify(u.password_hash, currentPassword)))
      throw AppError.forbidden('PASSWORD_INVALID', 'The current password is not correct');
    await this.db.tx(async () => {
      await this.storePin(userId, pin);
      await this.audit.record({
        action: 'update',
        subjectType: 'iam.user',
        subjectId: userId,
        after: { pin: 'set_by_user' },
      });
    });
  }
}
