import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { API_ENV, API_ORIGIN, DATABASE_URL } from '../env.js';
import { fx } from './fixture.js';

/**
 * Steps of a workflow that have no UI (a handheld scan done elsewhere, a courier or gateway webhook) go through the
 * API, as the API e2e helpers in apps/api/test/support do.
 */
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export async function call(method: string, path: string, body?: unknown, token?: string, extra: Json = {}) {
  const res = await fetch(`${API_ORIGIN}/api/v1${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (res.status >= 300) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 600)}`);
  return (text ? JSON.parse(text) : {}) as Json;
}

const tokens = new Map<string, string>();
/** A bearer token for a seeded user (password sign-in, cached per run). */
export async function tokenFor(email: string): Promise<string> {
  let t = tokens.get(email);
  if (!t) {
    t = (await call('POST', '/auth/login', { email, password: fx().password })).accessToken as string;
    tokens.set(email, t);
  }
  return t;
}

let pool: pg.Pool | undefined;
/** Read-only checks and values the system only sends out of band (OTP codes, gateway references). */
export async function sql<T extends Json = Json>(text: string, params: unknown[] = []): Promise<T[]> {
  pool ??= new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
  return (await pool.query(text, params)).rows as T[];
}
export async function closeDb() {
  await pool?.end();
  pool = undefined;
}

/** The OTP the customer receives: read from the queued SMS (the `log` provider never leaves the machine). */
export async function otpFor(phone: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const rows = await sql<{ rendered_body: string }>(
      `SELECT rendered_body FROM msg.message
       WHERE related_type = 'iam.otp_challenge' AND recipient = $1 ORDER BY created_at DESC LIMIT 1`,
      [phone],
    );
    const code = /(\d{6})/.exec(rows[0]?.rendered_body ?? '')?.[1];
    if (code) return code;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`no OTP message for ${phone}`);
}

/** A unique Indian mobile number in E.164. */
export const newPhone = () => `+919${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;

/**
 * The sandbox payment gateway (FakePaymentGateway, apps/api/src/modules/oms/ports.ts) signs its webhooks with a key
 * derived from JWT_SECRET; this is the gateway's side: the customer pays and the gateway reports the capture.
 */
export async function gatewayCapture(orderNo: string) {
  const [p] = await sql<{ gateway_order_ref: string; amount: string; method: string }>(
    `SELECT pi.gateway_order_ref, pi.amount::text, pi.method FROM om.payment_intent pi
     JOIN om.online_order o ON o.id = pi.order_id WHERE o.order_no = $1 ORDER BY pi.created_at DESC LIMIT 1`,
    [orderNo],
  );
  if (!p) throw new Error(`no payment intent for ${orderNo}`);
  const body = {
    id: `evt_${randomBytes(8).toString('hex')}`,
    event: 'payment.captured',
    orderRef: p.gateway_order_ref,
    paymentRef: `fake_pay_${randomBytes(8).toString('hex')}`,
    amount: Number(p.amount).toFixed(2),
    method: p.method,
  };
  const secret = createHmac('sha256', API_ENV.JWT_SECRET).update('oms.fake-gateway').digest('hex');
  return signedPost('/webhooks/payment-gateway', body, secret);
}

/** The sandbox courier's tracking webhook (FakeCourier). */
export async function courierEvent(awb: string, status: 'in_transit' | 'out_for_delivery' | 'delivered') {
  const body = { id: `trk_${randomBytes(8).toString('hex')}`, awb, status, at: new Date().toISOString() };
  const secret = createHmac('sha256', API_ENV.JWT_SECRET).update('oms.fake-courier').digest('hex');
  return signedPost('/webhooks/courier', body, secret);
}

/** `t=..,v1=..` over `${t}.${body}` (apps/api/src/platform/http/webhook-signature.ts). */
async function signedPost(path: string, body: Json, secret: string) {
  const raw = JSON.stringify(body);
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  const res = await fetch(`${API_ORIGIN}/api/v1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-enzi-signature': `t=${t},v1=${v1}` },
    body: raw,
  });
  if (res.status !== 200) throw new Error(`${path} → ${res.status} ${await res.text()}`);
  return res.json() as Promise<Json>;
}
