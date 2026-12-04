import { expect } from 'vitest';
import { otpCode } from './crm.js';
import type { Harness } from './harness.js';
import {
  A,
  bookAndDispatch,
  C,
  courierEvent,
  idem,
  type OmsWorld,
  order,
  pack,
  pay,
  pick,
  type SellableStyle,
  shipTo,
} from './oms.js';

export const R = '/api/v1/admin/rtn';

/** Storefront sign-in by phone + OTP (the customer is created on first use); returns the bearer header. */
export async function signIn(h: Harness, ph: string): Promise<Record<string, string>> {
  const r = await h.http().post(`${C}/auth/otp/request`).send({ phone: ph }).expect(200);
  const code = await otpCode(h, r.body.challengeId);
  const v = await h
    .http()
    .post(`${C}/auth/otp/verify`)
    .send({ phone: ph, challengeId: r.body.challengeId, code, firstName: 'Asha' })
    .expect(200);
  return { Authorization: `Bearer ${v.body.customerToken}` };
}

export interface Delivered {
  orderId: string;
  orderNo: string;
  customerId: string;
  lines: { id: string; skuId: string; qty: number; lineTotal: string }[];
  fulfilmentId: string;
}

/**
 * A signed-in customer orders, pays, and the warehouse ships the single fulfilment, which the courier delivers.
 * Events are drained (CRM earns on delivery for members).
 */
export async function deliveredOrder(
  h: Harness,
  w: OmsWorld,
  s: SellableStyle,
  auth: Record<string, string>,
  lines: { skuId: string; qty: number }[],
): Promise<Delivered> {
  const cart = await h.http().post(`${C}/cart`).set(auth).set(idem()).send({ lines });
  expect(cart.status, JSON.stringify(cart.body)).toBe(201);
  const res = await h
    .http()
    .post(`${C}/checkout`)
    .set(auth)
    .set(idem())
    .send({ cartToken: cart.body.cartToken, shipTo, paymentMethod: 'upi' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const orderId = res.body.order.id as string;
  await pay(h, res.body.payment.gatewayOrderRef);
  const o = await order(h, w, orderId);
  const f = o.fulfilments[0]!;
  const barcodes = new Map(s.skus.map((k) => [k.id, k.primaryBarcode]));
  await pick(h, w, f.pickListId!, barcodes);
  const pkg = await pack(h, w, f.pickListId!, f.id, lines);
  const awb = await bookAndDispatch(h, w, f.id, pkg);
  await courierEvent(h, awb, 'delivered');
  await h.drainEvents();
  const full = await h.http().get(`${A}/orders/${orderId}`).set(w.ecom.auth).expect(200);
  expect(full.body.status).toBe('delivered');
  return {
    orderId,
    orderNo: res.body.order.orderNo,
    customerId: full.body.customerId,
    lines: full.body.lines,
    fulfilmentId: f.id,
  };
}

/** The warehouse scans the returned units on the return's WMS receipt and completes it; events are drained. */
export async function receiveReturn(
  h: Harness,
  w: OmsWorld,
  receiptId: string,
  units: { barcode: string; qty: number; damaged?: boolean }[],
) {
  for (const u of units)
    await h
      .http()
      .post(`/api/v1/store/wms/receipts/${receiptId}/scan`)
      .set(w.op.auth)
      .set(idem())
      .send({ barcode: u.barcode, qty: String(u.qty), damaged: u.damaged ?? false })
      .expect(200);
  const done = await h
    .http()
    .post(`/api/v1/admin/wms/receipts/${receiptId}/complete`)
    .set(w.sup.auth)
    .send({});
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  await h.drainEvents();
}

export async function getReturn(h: Harness, w: OmsWorld, id: string) {
  const r = await h.http().get(`${R}/returns/${id}`).set(w.ecom.auth);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as {
    id: string;
    returnNo: string;
    status: string;
    feeAmount: string;
    creditAmount: string;
    refundMethod: string;
    receiptId: string | null;
    pickupAwb: string | null;
    policyBreaches: string[];
    lines: {
      id: string;
      skuId: string;
      qty: number;
      qtyReceived: number;
      inspectionOutcome: string | null;
    }[];
    exchange: {
      replacementId: string;
      status: string;
      holdUntilReturnReceived: boolean;
    } | null;
  };
}
