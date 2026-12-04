import { Inject, Injectable } from '@nestjs/common';
import { jwtVerify, SignJWT } from 'jose';
import { ENV, type Env } from '../../platform/config/env.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { AppError } from '../../platform/errors/app-error.js';

const TTL_SECONDS = 12 * 3600; // [ASM] storefront session length

/**
 * Storefront customer session (spec §8.2 "customer / guest token"). A phone verified by OTP gets a short-lived
 * HS256 token with `typ: customer`; staff tokens (`typ: user`) and customer tokens never pass each other's checks.
 */
@Injectable()
export class CustomerSession {
  private readonly key: Uint8Array;

  constructor(@Inject(ENV) env: Env) {
    // A distinct derivation so a customer token can never be replayed as a staff token even if typ checks change.
    this.key = new TextEncoder().encode(`${env.JWT_SECRET}:commerce`);
  }

  async issue(customerId: string): Promise<{ customerToken: string; expiresIn: number }> {
    const customerToken = await new SignJWT({ typ: 'customer' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(customerId)
      .setIssuedAt()
      .setExpirationTime(`${TTL_SECONDS}s`)
      .sign(this.key);
    return { customerToken, expiresIn: TTL_SECONDS };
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
