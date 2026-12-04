import { randomUUID } from 'node:crypto';
import { uuidv7 } from '@enzi/domain-kernel';
import { expect } from 'vitest';
import { StockService } from '../../src/modules/inv/index.js';
import {
  COURIER,
  type FakeCourier,
  type FakePaymentGateway,
  PAYMENT_GATEWAY,
} from '../../src/modules/oms/index.js';
import { RequestContext } from '../../src/platform/context/request-context.js';
import { otpCode, phone } from './crm.js';
import { devMasters, type DevRef } from './dev.js';
import { type Fixture, type Harness, uniq } from './harness.js';

type User = Awaited<ReturnType<Harness['user']>>;

export const C = '/api/v1/commerce';
export const A = '/api/v1/admin/oms';
const WMS = '/api/v1/admin/wms';
const HH = '/api/v1/store/wms';
export const idem = () => ({ 'Idempotency-Key': randomUUID() });

export interface OmsWorld {
  org: Fixture;
  ref: DevRef;
  hsnId: string;
  merch: User;
  founder: User;
  ecom: User;
  sup: User;
  op: User;
}

/** Organisation (online-fulfilment warehouse), PIM masters with an approved 5 % / 18 % HSN rule, and the roles. */
export async function omsWorld(h: Harness): Promise<OmsWorld> {
  const org = await h.org();
  const merch = await h.user([{ role: 'MERCHANDISER' }]);
  const founder = await h.user([{ role: 'FOUNDER' }]);
  const fc = await h.user([{ role: 'FINANCE_CONTROLLER' }]);
  const reviewer = await h.user([{ role: 'EXTERNAL_REVIEWER' }]);
  const ref = await devMasters(h, merch);
  const hsn = await h
    .http()
    .post('/api/v1/admin/tax/hsn-codes')
    .set(fc.auth)
    .send({
      code: `61${String(Math.floor(Math.random() * 999999)).padStart(6, '0')}`,
      description: 'Leggings',
    })
    .expect(201);
  const rule = await h
    .http()
    .post('/api/v1/admin/tax/rate-rules')
    .set(fc.auth)
    .send({
      hsnCodeId: hsn.body.id,
      effectiveFrom: '2025-01-01',
      unitValueThreshold: '2500',
      rateBelowPct: '5',
      rateAtOrAbovePct: '18',
    })
    .expect(201);
  await h
    .http()
    .post(`/api/v1/admin/approvals/${rule.body.approvalRequestId}/decision`)
    .set(reviewer.auth)
    .send({ decision: 'approve' })
    .expect(200);
  const wh = org.locations.wh;
  return {
    org,
    ref,
    hsnId: hsn.body.id,
    merch,
    founder,
    ecom: await h.user([{ role: 'ECOM_OPS' }]),
    sup: await h.user([{ role: 'WAREHOUSE_SUPERVISOR', scopeType: 'location', scopeId: wh }]),
    op: await h.user([{ role: 'WAREHOUSE_OPERATOR', scopeType: 'location', scopeId: wh }]),
  };
}

export interface SellableStyle {
  styleCode: string;
  styleColourId: string;
  skus: { id: string; skuCode: string; sizeCode: string; primaryBarcode: string }[];
}

/** An active style with one colourway (S/M/L) and an approved retail price for the colourway. */
export async function sellableStyle(h: Harness, w: OmsWorld, price = '1999'): Promise<SellableStyle> {
  const styleCode = `OM${uniq().slice(-6)}`;
  const st = await h
    .http()
    .post('/api/v1/admin/pim/styles')
    .set(w.merch.auth)
    .send({
      styleCode,
      name: 'Online Legging',
      categoryId: w.ref.categoryId,
      gender: 'women',
      seasonId: w.ref.seasonId,
      sizeScaleId: w.ref.scaleId,
      hsnCodeId: w.hsnId,
    })
    .expect(201);
  const col = await h
    .http()
    .post(`/api/v1/admin/pim/styles/${st.body.id}/colours`)
    .set(w.merch.auth)
    .send({ colourId: w.ref.colourIds[0] })
    .expect(201);
  const pc = await h
    .http()
    .post('/api/v1/admin/pim/price-changes')
    .set(w.merch.auth)
    .send({
      priceList: 'RETAIL_INR',
      validFrom: '2026-01-01',
      lines: [{ styleColourId: col.body.id, price, mrp: price }],
    })
    .expect(201);
  await h
    .http()
    .post(`/api/v1/admin/approvals/${pc.body.approvalRequestId}/decision`)
    .set(w.founder.auth)
    .send({ decision: 'approve' })
    .expect(200);
  // Activation needs images and bulk approval (PIM's own tests); here the style is simply made live.
  await h.db.query(`UPDATE pim.style SET status = 'active' WHERE id = $1`, [st.body.id]);
  await h.db.query(`UPDATE pim.style_colour SET status = 'active' WHERE id = $1`, [col.body.id]);
  const full = await h.http().get(`/api/v1/admin/pim/styles/${st.body.id}`).set(w.merch.auth).expect(200);
  return {
    styleCode,
    styleColourId: col.body.id,
    skus: full.body.skus as SellableStyle['skus'],
  };
}

export async function stockAt(h: Harness, skuId: string, locationId: string, qty: number) {
  return RequestContext.asSystem(() =>
    h.app.get(StockService).post({
      movementType: qty > 0 ? 'adjustment_gain' : 'adjustment_loss',
      skuId,
      locationId,
      stockStatus: 'available',
      qty,
      unitCost: qty > 0 ? '400' : undefined,
      sourceType: 'test.seed',
      sourceId: uuidv7(),
    }),
  );
}

export const gateway = (h: Harness) => h.app.get<FakePaymentGateway>(PAYMENT_GATEWAY);
export const courier = (h: Harness) => h.app.get<FakeCourier>(COURIER);

export const shipTo = {
  name: 'Asha Rao',
  line1: '12 Linking Road',
  city: 'Mumbai',
  stateCode: '27',
  postalCode: '400050',
};

/** Verify a phone with an OTP of the given purpose; returns the challenge and code. */
export async function verifiedOtp(h: Harness, ph: string, purpose: 'customer_login' | 'guest_checkout') {
  const r = await h.http().post(`${C}/auth/otp/request`).send({ phone: ph, purpose }).expect(200);
  return { challengeId: r.body.challengeId as string, code: await otpCode(h, r.body.challengeId) };
}

export interface Placed {
  orderId: string;
  orderNo: string;
  lines: { id: string; skuId: string; lineTotal: string; status: string }[];
  gatewayOrderRef: string;
  amount: string;
  token: string;
  auth: Record<string, string>;
  phone: string;
}

/** Guest checkout: cart → phone OTP → order + payment intent. */
export async function guestOrder(
  h: Harness,
  lines: { skuId: string; qty: number }[],
  profile: Record<string, unknown> = {},
): Promise<Placed> {
  const cart = await h.http().post(`${C}/cart`).set(idem()).send({ lines });
  expect(cart.status, JSON.stringify(cart.body)).toBe(201);
  const ph = phone();
  const otp = await verifiedOtp(h, ph, 'guest_checkout');
  const res = await h
    .http()
    .post(`${C}/checkout`)
    .set(idem())
    .send({
      cartToken: cart.body.cartToken,
      shipTo,
      paymentMethod: 'upi',
      guest: { phone: ph, ...otp, firstName: 'Asha', ...profile },
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return {
    orderId: res.body.order.id,
    orderNo: res.body.order.orderNo,
    lines: res.body.order.lines,
    gatewayOrderRef: res.body.payment.gatewayOrderRef,
    amount: res.body.payment.amount,
    token: res.body.customerToken,
    auth: { Authorization: `Bearer ${res.body.customerToken}` },
    phone: ph,
  };
}

/** The customer pays at the gateway; the gateway's signed webhook arrives. */
export async function pay(
  h: Harness,
  gatewayOrderRef: string,
): Promise<{ body: unknown; signature: string }> {
  const { body, signature } = gateway(h).pay(gatewayOrderRef);
  const res = await h
    .http()
    .post('/api/v1/webhooks/payment-gateway')
    .set('x-enzi-signature', signature)
    .send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { body, signature };
}

export async function courierEvent(
  h: Harness,
  awb: string,
  status: Parameters<FakeCourier['event']>[1],
  reason?: string,
) {
  const { body, signature } = courier(h).event(awb, status, reason);
  const res = await h.http().post('/api/v1/webhooks/courier').set('x-enzi-signature', signature).send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

export async function order(h: Harness, w: OmsWorld, orderId: string) {
  const r = await h.http().get(`${A}/orders/${orderId}`).set(w.ecom.auth).expect(200);
  return r.body as {
    status: string;
    paymentStatus: string;
    refundedTotal: string;
    lines: { id: string; skuId: string; status: string; reservationId: string | null }[];
    fulfilments: { id: string; status: string; pickListId: string | null; awbNo: string | null }[];
    cancellations: { initiatedBy: string; refundMethod: string; refundAmount: string; reasonCode: string }[];
  };
}

export async function fulfilment(h: Harness, w: OmsWorld, id: string) {
  const r = await h.http().get(`${A}/fulfilments/${id}`).set(w.ecom.auth).expect(200);
  return r.body as {
    id: string;
    status: string;
    pickListId: string;
    awbNo: string | null;
    attemptCount: number;
    rtoReceiptId: string | null;
    lines: { orderLineId: string; fulfilmentLineStatus: string }[];
  };
}

/** Pick the tasks of the given SKUs on a pick list (scan bin + barcode). */
export async function pick(
  h: Harness,
  w: OmsWorld,
  pickListId: string,
  barcodes: Map<string, string>,
  only?: string[],
) {
  const pl = await h.http().get(`${WMS}/pick-lists/${pickListId}`).set(w.sup.auth).expect(200);
  for (const t of pl.body.tasks as {
    id: string;
    skuId: string;
    binCode: string;
    qtyToPick: number;
    status: string;
  }[]) {
    if (t.status !== 'open' || (only && !only.includes(t.skuId))) continue;
    const r = await h
      .http()
      .post(`${HH}/pick-lists/${pickListId}/tasks/${t.id}/confirm`)
      .set(w.op.auth)
      .set(idem())
      .send({ binCode: t.binCode, barcode: barcodes.get(t.skuId), qty: t.qtyToPick });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
}

export async function pack(
  h: Harness,
  w: OmsWorld,
  pickListId: string,
  fulfilmentId: string,
  lines: { skuId: string; qty: number }[],
) {
  const r = await h
    .http()
    .post(`${WMS}/packages`)
    .set(w.op.auth)
    .send({ pickListId, fulfilmentId, weightKg: '0.4', lines });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}

/** OMS books the courier (AWB onto the WMS label), then WMS dispatches; events are drained. */
export async function bookAndDispatch(h: Harness, w: OmsWorld, fulfilmentId: string, packageId: string) {
  const b = await h.http().post(`${A}/fulfilments/${fulfilmentId}/book-courier`).set(w.ecom.auth);
  expect(b.status, JSON.stringify(b.body)).toBe(200);
  const d = await h.http().post(`${WMS}/packages/${packageId}/dispatch`).set(w.sup.auth);
  expect(d.status, JSON.stringify(d.body)).toBe(200);
  await h.drainEvents();
  return b.body.awbNo as string;
}

/** Messages sent for an order: template code and channel. */
export async function messages(h: Harness, orderId: string) {
  return h.db.query<{ code: string; channel: string; recipient: string; status: string }>(
    `SELECT t.code, m.channel, m.recipient, m.status FROM msg.message m JOIN msg.template t ON t.id = m.template_id
     WHERE m.related_type = 'om.online_order' AND m.related_id = $1 ORDER BY m.created_at`,
    [orderId],
  );
}

export const events = (h: Harness, type: string, aggregateId: string) =>
  h.db.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM intg.outbox_event WHERE event_type = $1 AND aggregate_id = $2 ORDER BY occurred_at`,
    [type, aggregateId],
  );
