import { hash, verify } from '@node-rs/argon2';
import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { jwtVerify, SignJWT } from 'jose';
import { AuditService } from '../audit/audit.service.js';
import { ENV, type Env } from '../config/env.js';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';
import { AppError } from '../errors/app-error.js';
import { decrypt, encrypt, newTotpSecret, randomToken, sha256, verifyTotp } from './crypto.js';

export interface AccessClaims {
  sub: string;
  email: string;
  typ: 'user';
  mfa: boolean; // MFA satisfied (or not required)
}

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

/** Staff authentication (spec §7.7): argon2id password, TOTP MFA, 15-min access JWT, rotating refresh token. */
@Injectable()
export class AuthService {
  private readonly key: Uint8Array;
  private readonly dataKey: Buffer;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(ENV) private readonly env: Env,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {
    this.key = new TextEncoder().encode(env.JWT_SECRET);
    this.dataKey = Buffer.from(env.DATA_ENCRYPTION_KEY, 'base64');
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
    if (!(await verify(u.password_hash, password))) {
      await this.db.query(
        `UPDATE iam."user" SET failed_logins = failed_logins + 1,
           status = CASE WHEN failed_logins + 1 >= $2 THEN 'locked' ELSE status END WHERE id = $1`,
        [u.id, MAX_FAILED],
      );
      return fail('bad password');
    }
    let mfaOk = !u.mfa_required && !u.mfa_enrolled;
    if (u.mfa_enrolled && u.mfa_secret) {
      if (!totpCode) throw AppError.unauthorized('MFA code required', 'MFA_REQUIRED');
      if (!verifyTotp(decrypt(u.mfa_secret, this.dataKey), totpCode))
        return fail('bad totp', 'MFA_INVALID', 'MFA code is incorrect');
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
  ): Promise<TokenPair> {
    const accessToken = await new SignJWT({ email, typ: 'user', mfa } satisfies Omit<AccessClaims, 'sub'>)
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime(`${this.env.ACCESS_TOKEN_TTL_SECONDS}s`)
      .sign(this.key);
    const refreshToken = randomToken();
    await this.db.query(
      `INSERT INTO iam.refresh_token (id, user_id, token_hash, expires_at) VALUES ($1,$2,$3, now() + ($4 || ' hours')::interval)`,
      [uuidv7(), userId, sha256(refreshToken), String(this.env.REFRESH_TOKEN_TTL_HOURS)],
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
      return { sub: payload.sub, email: String(payload.email), typ: 'user', mfa: payload.mfa === true };
    } catch {
      throw AppError.unauthorized('Access token is invalid or expired', 'TOKEN_INVALID');
    }
  }

  /** Rotating refresh: the old token is revoked; reuse of a revoked token revokes the whole chain. */
  async refresh(refreshToken: string): Promise<TokenPair> {
    return this.db.tx(async () => {
      const row = await this.db.one<{
        id: string;
        user_id: string;
        revoked_at: Date | null;
        expires_at: Date;
        email: string;
        mfa_enrolled: boolean;
        mfa_required: boolean;
        status: string;
      }>(
        `SELECT t.id, t.user_id, t.revoked_at, t.expires_at, u.email, u.mfa_enrolled, u.mfa_required, u.status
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
      const pair = await this.issue(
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
}
