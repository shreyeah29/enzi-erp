import { createHmac } from 'node:crypto';
import { safeEqual } from '../iam/crypto.js';

/** Webhooks older (or further in the future) than this are refused as replays (SECURITY_REVIEW M8). */
export const WEBHOOK_MAX_AGE_SECONDS = 300;

/** Request with the raw body kept by NestFactory.create({ rawBody: true }). */
export interface RawBodyReq {
  rawBody?: Buffer;
}

/** The exact bytes that were signed: the raw request body when available, else the JSON re-serialisation. */
export function signedPayload(body: unknown, req?: RawBodyReq): string {
  return req?.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(body);
}

/**
 * Signature header `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<payload>">`. The timestamp is covered by the MAC,
 * so a captured request cannot be replayed after the window. [ASM] Real providers' own schemes replace this in
 * their adapters (OD-22, OD-24, OD-25).
 */
export function signWebhook(secret: string, payload: string, at = Date.now()): string {
  const t = Math.floor(at / 1000);
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex')}`;
}

export function verifyWebhook(
  secret: string,
  payload: string,
  header: string | undefined,
  now = Date.now(),
): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(
    header.split(',').map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !parts.v1) return false;
  if (Math.abs(Math.floor(now / 1000) - t) > WEBHOOK_MAX_AGE_SECONDS) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
  return safeEqual(expected, parts.v1);
}
