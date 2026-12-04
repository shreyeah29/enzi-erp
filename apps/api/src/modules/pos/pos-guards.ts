import { AppError } from '../../platform/errors/app-error.js';

/**
 * AC-27 (DQ 8.3): the POS has no discount or price-override capability. Every POS request body is scanned (nested
 * objects and arrays included) and any field that could carry a discount, a manual price or an override is refused
 * with a stable code, before schema validation. The unit price always comes from PIM on the server.
 */
const PRICE_KEYS =
  /(discount|markdown|override|price|amountoff|percentoff|pctoff|rebate|coupon|promo|manualamount|lineamount|linenet|unitamount)/i;

export function findPriceFields(body: unknown, path = ''): string[] {
  if (Array.isArray(body)) return body.flatMap((v, i) => findPriceFields(v, `${path}[${i}]`));
  if (!body || typeof body !== 'object') return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    const p = path ? `${path}.${k}` : k;
    if (PRICE_KEYS.test(k)) out.push(p);
    out.push(...findPriceFields(v, p));
  }
  return out;
}

export function assertNoPriceFields(body: unknown): void {
  const fields = findPriceFields(body);
  if (fields.length)
    throw AppError.badRequest(
      'POS_DISCOUNT_NOT_SUPPORTED',
      'The POS has no discount or price-override function; prices come from the price list',
      { fields },
    );
}

/**
 * AC-28 (DQ 8.4, §10.3): no sale is ever queued offline. A completion request that carries an offline / queue
 * marker, or whose till timestamp shows it was made long before it reached the server, is refused. The cart stays
 * open and the till shows "waiting for connection".
 */
const OFFLINE_KEYS = new Set([
  'offline',
  'isoffline',
  'queued',
  'queuedat',
  'offlinequeuedat',
  'offlineid',
  'offlinequeueid',
  'queueid',
  'syncedfromoffline',
  'createdoffline',
]);
const OFFLINE_HEADERS = ['x-offline-queued', 'x-pos-offline', 'x-offline-sync'];

/** [ASM §10.3] A completion may reach the server up to 5 minutes after the till stamped it (slow link, retries). */
export const MAX_COMPLETION_AGE_MS = 5 * 60_000;
/** A till clock more than 2 minutes ahead of the server is not trusted. */
export const MAX_CLOCK_AHEAD_MS = 2 * 60_000;

export function offlineReason(
  body: unknown,
  headers: Record<string, string | string[] | undefined>,
  now = Date.now(),
): string | null {
  for (const h of OFFLINE_HEADERS) {
    const v = headers[h];
    if (v !== undefined && String(v).toLowerCase() !== 'false' && String(v) !== '0')
      return `offline marker header ${h}`;
  }
  if (body && typeof body === 'object') {
    for (const [k, v] of Object.entries(body as Record<string, unknown>))
      if (OFFLINE_KEYS.has(k.toLowerCase()) && v !== false && v !== null && v !== undefined)
        return `offline marker field ${k}`;
    const ts = (body as Record<string, unknown>).clientTimestamp;
    if (typeof ts === 'string') {
      const t = Date.parse(ts);
      if (Number.isNaN(t)) return null; // schema validation reports it
      if (now - t > MAX_COMPLETION_AGE_MS) return 'the sale was stamped by the till too long ago (queued)';
      if (t - now > MAX_CLOCK_AHEAD_MS) return 'the till clock is ahead of the server';
    }
  }
  return null;
}

export function assertOnline(
  body: unknown,
  headers: Record<string, string | string[] | undefined>,
  now = Date.now(),
): void {
  const reason = offlineReason(body, headers, now);
  if (reason)
    throw AppError.rule(
      'POS_OFFLINE_SALE_REJECTED',
      'Sales cannot be completed offline or from a queue. Waiting for connection, sale not completed.',
      { reason },
    );
}
