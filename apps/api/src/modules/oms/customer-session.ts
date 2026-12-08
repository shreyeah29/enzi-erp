import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { jwtVerify, SignJWT } from 'jose';
import { ENV, type Env } from '../../platform/config/env.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { AppError } from '../../platform/errors/app-error.js';
import { randomToken, sha256 } from '../../platform/iam/crypto.js';

/**
 * Customer access token lifetime. [ASM] One hour: the storefront keeps it in memory only and renews it from the
 * httpOnly refresh cookie (30 days, spec §7.7) on reload or when it expires (SECURITY_REVIEW M2).
 */
const TTL_SECONDS = 3600;

export interface CustomerTokens {
  customerToken: string;
  expiresIn: number;
  /** Goes into the httpOnly `enzi_crt` cookie; the controller removes it from the JSON body. */
  refreshToken: string;
}

/**
 * Storefront customer session (spec §8.2 "customer / guest token"). A phone verified by OTP gets a short-lived
 * HS256 token with `typ: customer`; staff tokens (`typ: user`) and customer tokens never pass each other's checks.
 */
@Injectable()
export class CustomerSession {
  private readonly key: Uint8Array;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(Db) private readonly db: Db,
  ) {
    // A distinct derivation so a customer token can never be replayed as a staff token even if typ checks change.
    this.key = new TextEncoder().encode(`${env.JWT_SECRET}:commerce`);
  }

  /** Refresh cookie lifetime in seconds. */
  get refreshMaxAgeSeconds(): number {
    return this.env.CUSTOMER_REFRESH_TOKEN_TTL_DAYS * 86_400;
  }

  async issue(customerId: string): Promise<CustomerTokens> {
    const customerToken = await new SignJWT({ typ: 'customer' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(customerId)
      .setIssuedAt()
      .setExpirationTime(`${TTL_SECONDS}s`)
      .sign(this.key);
    const refreshToken = randomToken();
    await this.db.query(
      `INSERT INTO iam.refresh_token (id, customer_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + ($4 || ' days')::interval)`,
      [uuidv7(), customerId, sha256(refreshToken), String(this.env.CUSTOMER_REFRESH_TOKEN_TTL_DAYS)],
    );
    return { customerToken, expiresIn: TTL_SECONDS, refreshToken };
  }

  /** Rotating refresh, as for staff: the old token is revoked; reuse of a revoked token revokes all the customer's. */
  async refresh(refreshToken: string): Promise<CustomerTokens> {
    return this.db.tx(async () => {
      const row = await this.db.one<{
        id: string;
        customer_id: string | null;
        revoked_at: Date | null;
        expires_at: Date;
        status: string | null;
      }>(
        `SELECT t.id, t.customer_id, t.revoked_at, t.expires_at, c.status
         FROM iam.refresh_token t LEFT JOIN crm.customer c ON c.id = t.customer_id
         WHERE t.token_hash = $1 FOR UPDATE OF t`,
        [sha256(refreshToken)],
      );
      if (!row?.customer_id)
        throw AppError.unauthorized('Customer session is invalid', 'OMS_SESSION_INVALID');
      if (row.revoked_at) {
        await this.db.detached(() =>
          this.db.query(
            `UPDATE iam.refresh_token SET revoked_at = now() WHERE customer_id = $1 AND revoked_at IS NULL`,
            [row.customer_id],
          ),
        );
        throw AppError.unauthorized('Customer session was already used', 'OMS_SESSION_INVALID');
      }
      // A merged or anonymised customer (privacy deletion) has no session any more.
      if (row.expires_at.getTime() < Date.now() || row.status !== 'active')
        throw AppError.unauthorized('Customer session expired', 'OMS_SESSION_INVALID');
      const next = await this.issue(row.customer_id);
      await this.db.query(
        `UPDATE iam.refresh_token SET revoked_at = now(),
           replaced_by = (SELECT id FROM iam.refresh_token WHERE token_hash = $2) WHERE id = $1`,
        [row.id, sha256(next.refreshToken)],
      );
      return next;
    });
  }

  async logout(refreshToken: string): Promise<void> {
    await this.db.query(
      `UPDATE iam.refresh_token SET revoked_at = now()
       WHERE token_hash = $1 AND customer_id IS NOT NULL AND revoked_at IS NULL`,
      [sha256(refreshToken)],
    );
  }

  /** The signed-in customer, or null for a guest. An invalid token is a 401 (never silently a guest). */
  async optional(headers: Record<string, unknown>): Promise<string | null> {
    const h = headers.authorization;
    if (typeof h !== 'string' || !h.startsWith('Bearer ')) return null;
    try {
      const { payload } = await jwtVerify(h.slice(7), this.key, { algorithms: ['HS256'] });
      if (payload.typ !== 'customer' || typeof payload.sub !== 'string') throw new Error('bad token type');
      RequestContext.current().actor = { type: 'customer', id: payload.sub };
      return payload.sub;
    } catch {
      throw AppError.unauthorized('Customer session is invalid or expired', 'OMS_SESSION_INVALID');
    }
  }

  async require(headers: Record<string, unknown>): Promise<string> {
    const id = await this.optional(headers);
    if (!id) throw AppError.unauthorized('Sign in with your phone number first', 'OMS_SESSION_REQUIRED');
    return id;
  }
}
