import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StockService } from '../src/modules/inv/index.js';
import { RequestContext } from '../src/platform/context/request-context.js';
import { otpCode, phone } from './support/crm.js';
import { Harness } from './support/harness.js';
import {
  A,
  bookAndDispatch,
  C,
  courierEvent,
  events,
  fulfilment,
  gateway,
  guestOrder,
  idem,
  messages,
  type OmsWorld,
  omsWorld,
  order,
  pack,
  pay,
  pick,
  type SellableStyle,
  sellableStyle,
  shipTo,
  stockAt,
  verifiedOtp,
} from './support/oms.js';

const h = new Harness();
let w: OmsWorld;

beforeAll(async () => {
  await h.start();
  w = await omsWorld(h);
});
afterAll(() => h.stop());

const barcodes = (s: SellableStyle) => new Map(s.skus.map((k) => [k.id, k.primaryBarcode]));
const onHand = (skuId: string) => h.app.get(StockService).onHand(skuId, w.org.locations.wh);
const reservationOf = (lineId: string) =>
  RequestContext.asSystem(() =>
    h.app.get(StockService).getReservation({ sourceType: 'online_order_line', sourceId: lineId }),
  ).then(
    (r) => r as { skuId: string; status: string },
    () => null,
  );

/** Ship a one-fulfilment order completely: pick, pack, book, dispatch. Returns the fulfilment id and AWB. */
async function shipAll(s: SellableStyle, orderId: string, lines: { skuId: string; qty: number }[]) {
  const o = await order(h, w, orderId);
  const f = o.fulfilments[0]!;
  await pick(h, w, f.pickListId!, barcodes(s));
  const pkg = await pack(h, w, f.pickListId!, f.id, lines);
  const awb = await bookAndDispatch(h, w, f.id, pkg);
  return { fulfilmentId: f.id, awb };
}

describe('Commerce catalogue', () => {
  it('serves styles with prices and buffered availability (AC-34 exposed)', async () => {
    const s = await sellableStyle(h, w, '1499');
    await stockAt(h, s.skus[0]!.id, w.org.locations.wh, 3);
    const res = await h.http().get(`${C}/catalogue/styles/${s.styleCode}`).expect(200);
    const sizes = res.body.colourways[0].sizes as { skuId: string; price: string; available: number }[];
    expect(sizes.find((x) => x.skuId === s.skus[0]!.id)).toMatchObject({ price: '1499.00', available: 1 });
    expect(sizes.find((x) => x.skuId === s.skus[1]!.id)).toMatchObject({ available: 0 });
    const av = await h.http().get(`${C}/availability?skuIds=${s.skus[0]!.id}`).expect(200);
    expect(av.body[0]).toMatchObject({ available: 1, inStock: true });
  });
});

describe('AC-39 guest checkout with phone + OTP, prepaid only', () => {
  it('AC-39 guest checkout verifies the phone, creates the customer account, and offers no COD', async () => {
    const s = await sellableStyle(h, w);
    await stockAt(h, s.skus[0]!.id, w.org.locations.wh, 10);

    const methods = await h.http().get(`${C}/payment-methods`).expect(200);
    expect(methods.body.methods).toEqual(['upi', 'card', 'netbanking', 'wallet']);
    expect(methods.body.methods).not.toContain('cod');
    expect(methods.body.cashOnDelivery).toBe(false);

    const cart = await h
      .http()
      .post(`${C}/cart`)
      .set(idem())
      .send({ lines: [{ skuId: s.skus[0]!.id, qty: 2 }] })
      .expect(201);
    expect(cart.body.total).toBe('3998.00');
    const ph = phone();

    // COD does not exist as a payment method.
    const otp1 = await verifiedOtp(h, ph, 'guest_checkout');
    const cod = await h
      .http()
      .post(`${C}/checkout`)
      .set(idem())
      .send({ cartToken: cart.body.cartToken, shipTo, paymentMethod: 'cod', guest: { phone: ph, ...otp1 } });
    expect(cod.status).toBe(400);

    // Without a verified phone there is no checkout.
    const anon = await h
      .http()
      .post(`${C}/checkout`)
      .set(idem())
      .send({ cartToken: cart.body.cartToken, shipTo, paymentMethod: 'upi' });
    expect(anon.status).toBe(401);
    const wrong = await h
      .http()
      .post(`${C}/checkout`)
      .set(idem())
      .send({
        cartToken: cart.body.cartToken,
        shipTo,
        paymentMethod: 'upi',
        guest: {
          phone: ph,
          challengeId: otp1.challengeId,
          code: otp1.code === '000000' ? '111111' : '000000',
        },
      });
    expect(wrong.body.code).toBe('CRM_OTP_INVALID');

    const res = await h
      .http()
      .post(`${C}/checkout`)
      .set(idem())
      .send({
        cartToken: cart.body.cartToken,
        shipTo,
        paymentMethod: 'card',
        guest: { phone: ph, ...otp1, firstName: 'Meera', email: 'meera@example.com' },
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.customer).toEqual({ created: true, guest: true });
    expect(res.body.order).toMatchObject({
      status: 'pending_payment',
      isGuestCheckout: true,
      orderTotal: '3998.0000',
    });
    expect(res.body.payment).toMatchObject({ method: 'card', amount: '3998.00' });

    // The account exists and the customer can sign in with the same phone and see the order.
    const login = await verifiedOtp(h, ph, 'customer_login');
    const v = await h
      .http()
      .post(`${C}/auth/otp/verify`)
      .send({ phone: ph, ...login })
      .expect(200);
    expect(v.body.created).toBe(false);
    const me = await h
      .http()
      .get(`${C}/me`)
      .set({ Authorization: `Bearer ${v.body.customerToken}` })
      .expect(200);
    expect(me.body.customer).toMatchObject({ createdChannel: 'online', firstName: 'Meera' });
    const mine = await h
      .http()
      .get(`${C}/me/orders`)
      .set({ Authorization: `Bearer ${v.body.customerToken}` })
      .expect(200);
    expect(mine.body.map((o: { orderNo: string }) => o.orderNo)).toEqual([res.body.order.orderNo]);
    // A staff token is not a customer session, and the other way round.
    const staff = await h.http().get(`${C}/me`).set(w.ecom.auth);
    expect(staff.status).toBe(401);
    const asStaff = await h
      .http()
      .get(`${A}/orders`)
      .set({ Authorization: `Bearer ${v.body.customerToken}` });
    expect(asStaff.status).toBe(401);
  });
});

describe('AC-35 lock on payment success', () => {
  it('AC-35 reserves only at capture and auto-cancels and refunds a paid line that is out of stock', async () => {
    const s = await sellableStyle(h, w, '1200');
    const [a, b] = [s.skus[0]!.id, s.skus[1]!.id];
    await stockAt(h, a, w.org.locations.wh, 5);
    await stockAt(h, b, w.org.locations.wh, 3);
    const placed = await guestOrder(h, [
      { skuId: a, qty: 1 },
      { skuId: b, qty: 1 },
    ]);
    // Checkout reserved nothing.
    expect((await onHand(a)).reserved).toBe(0);
    expect(await reservationOf(placed.lines[0]!.id)).toBeNull();

    // Before payment arrives, B's stock is gone (sold in a store).
    await stockAt(h, b, w.org.locations.wh, -3);

    // A forged webhook is refused.
    const { body } = gateway(h).pay(placed.gatewayOrderRef);
    const forged = await h
      .http()
      .post('/api/v1/webhooks/payment-gateway')
      .set('x-enzi-signature', 'bad')
      .send(body);
    expect(forged.status).toBe(401);
    // M8: a correctly signed webhook older than the 5-minute window is refused as a replay.
    const replay = await h
      .http()
      .post('/api/v1/webhooks/payment-gateway')
      .set('x-enzi-signature', gateway(h).sign(body, Date.now() - 600_000))
      .send(body);
    expect(replay.status).toBe(401);
    const signed = gateway(h).sign(body);
    const ok = await h
      .http()
      .post('/api/v1/webhooks/payment-gateway')
      .set('x-enzi-signature', signed)
      .send(body);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.result).toMatchObject({ reserved: 1, cancelled: 1 });
    // The gateway retries the same event: nothing happens twice.
    const again = await h
      .http()
      .post('/api/v1/webhooks/payment-gateway')
      .set('x-enzi-signature', signed)
      .send(body);
    expect(again.body.duplicate).toBe(true);

    const o = await order(h, w, placed.orderId);
    const la = o.lines.find((l) => l.skuId === a)!;
    const lb = o.lines.find((l) => l.skuId === b)!;
    expect(la.status).toBe('allocated'); // reserved, and on a fulfilment pick list
    expect(lb.status).toBe('cancelled');
    expect(await reservationOf(la.id)).toMatchObject({ status: 'active', skuId: a });
    expect((await onHand(a)).reserved).toBe(1);
    expect(o.status).toBe('partially_cancelled');
    expect(o.paymentStatus).toBe('partially_refunded');
    expect(o.cancellations).toEqual([
      expect.objectContaining({
        initiatedBy: 'system_stock_unavailable',
        reasonCode: 'STOCK_UNAVAIL',
        refundMethod: 'store_credit',
        refundAmount: '1200.0000',
      }),
    ]);
    const msgs = await messages(h, placed.orderId);
    expect(msgs.map((m) => m.code)).toEqual(
      expect.arrayContaining(['OMS_ORDER_CONFIRMED', 'OMS_REFUND_ISSUED']),
    );
    expect((await events(h, 'om.order_line.cancelled', lb.id))[0]!.payload).toMatchObject({
      initiatedBy: 'system_stock_unavailable',
      refund: { method: 'store_credit', amount: '1200.00' },
    });
    expect(await events(h, 'om.order.paid', placed.orderId)).toHaveLength(1);
  });

  it('AC-35 a paid order whose only line is out of stock is cancelled and refunded in full', async () => {
    const s = await sellableStyle(h, w, '999');
    const a = s.skus[2]!.id;
    await stockAt(h, a, w.org.locations.wh, 3);
    const placed = await guestOrder(h, [{ skuId: a, qty: 1 }]);
    await stockAt(h, a, w.org.locations.wh, -3);
    await pay(h, placed.gatewayOrderRef);
    const o = await order(h, w, placed.orderId);
    expect(o.status).toBe('cancelled');
    expect(o.paymentStatus).toBe('refunded');
    expect(o.refundedTotal).toBe('999.0000');
    expect(o.fulfilments).toHaveLength(0);
  });
});

describe('AC-36 cancel or change size until packed', () => {
  it('AC-36 changes size and cancels before packing, refuses both once the line is packed', async () => {
    const s = await sellableStyle(h, w, '1500');
    const [S, M, L] = s.skus.map((k) => k.id) as [string, string, string];
    for (const k of [S, M, L]) await stockAt(h, k, w.org.locations.wh, 5);
    const placed = await guestOrder(h, [
      { skuId: S, qty: 1 },
      { skuId: M, qty: 1 },
    ]);
    await pay(h, placed.gatewayOrderRef);
    const [l1, l2] = placed.lines.map((l) => l.id) as [string, string];
    const url = (lineId: string, action: string) =>
      `${C}/me/orders/${placed.orderNo}/lines/${lineId}/${action}`;

    // Size change S → L: the new size is reserved, the old one released.
    const L_code = s.skus[2]!.skuCode;
    const ch = await h
      .http()
      .post(url(l1, 'change-size'))
      .set(placed.auth)
      .set(idem())
      .send({ toSkuCode: L_code });
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    expect(ch.body.lines.find((l: { id: string }) => l.id === l1)).toMatchObject({
      skuId: L,
      status: 'allocated',
    });
    expect((await onHand(S)).reserved).toBe(0);
    expect((await onHand(L)).reserved).toBe(1);
    expect(await reservationOf(l1)).toMatchObject({ skuId: L, status: 'active' });

    // An unavailable size is refused and the line keeps its size and reservation.
    await stockAt(h, S, w.org.locations.wh, -5);
    const none = await h
      .http()
      .post(url(l1, 'change-size'))
      .set(placed.auth)
      .set(idem())
      .send({ toSkuId: S });
    expect(none.status).toBe(409);
    expect(none.body.code).toBe('OMS_SIZE_UNAVAILABLE');
    expect(await reservationOf(l1)).toMatchObject({ skuId: L, status: 'active' });

    // Line 2 is picked and packed in the warehouse: no more changes.
    const o = await order(h, w, placed.orderId);
    const f1 = o.fulfilments.find((f) => f.status !== 'cancelled' && f.id)!;
    const f1Full = await fulfilment(h, w, f1.id);
    const f1Id = f1Full.lines.some((x) => x.orderLineId === l2 && x.fulfilmentLineStatus === 'active')
      ? f1.id
      : o.fulfilments.find((f) => f.id !== f1.id)!.id;
    const f1Row = await fulfilment(h, w, f1Id);
    await pick(h, w, f1Row.pickListId, barcodes(s), [M]);
    await pack(h, w, f1Row.pickListId, f1Id, [{ skuId: M, qty: 1 }]);
    const c2 = await h.http().post(url(l2, 'cancel')).set(placed.auth).set(idem()).send({});
    expect(c2.status).toBe(409);
    expect(c2.body.code).toBe('OMS_LINE_ALREADY_PACKED');
    const s2 = await h.http().post(url(l2, 'change-size')).set(placed.auth).set(idem()).send({ toSkuId: L });
    expect(s2.body.code).toBe('OMS_LINE_ALREADY_PACKED');

    // Line 1 (picked, not packed) can still be cancelled: reservation released, refund as store credit.
    const f2 = (await order(h, w, placed.orderId)).fulfilments.find(
      (f) => f.id !== f1Id && f.status === 'picking',
    )!;
    await pick(h, w, f2.pickListId!, barcodes(s), [L]);
    await h.drainEvents();
    expect((await order(h, w, placed.orderId)).lines.find((l) => l.id === l1)!.status).toBe('picked');
    const c1 = await h
      .http()
      .post(url(l1, 'cancel'))
      .set(placed.auth)
      .set(idem())
      .send({ note: 'changed my mind' });
    expect(c1.status, JSON.stringify(c1.body)).toBe(200);
    expect(c1.body).toMatchObject({ refundMethod: 'store_credit', refundAmount: '1500.00' });
    expect((await onHand(L)).reserved).toBe(0);
    const after = await order(h, w, placed.orderId);
    expect(after.lines.find((l) => l.id === l1)!.status).toBe('cancelled');
    expect(after.status).toBe('partially_cancelled');
    expect(await events(h, 'om.order_line.size_changed', l1)).toHaveLength(1);
  });
});

describe('AC-37 partial shipment', () => {
  it('AC-37 ships the lines the warehouse has, and the rest in a second fulfilment', async () => {
    const s = await sellableStyle(h, w, '1100');
    const [a, b] = [s.skus[0]!.id, s.skus[1]!.id];
    await stockAt(h, a, w.org.locations.wh, 4);
    await stockAt(h, b, w.org.locations.wh, 4);
    const placed = await guestOrder(h, [
      { skuId: a, qty: 1 },
      { skuId: b, qty: 2 },
    ]);
    await pay(h, placed.gatewayOrderRef);
    const o = await order(h, w, placed.orderId);
    const f1 = o.fulfilments[0]!;
    // The picker finds A but not B; the supervisor closes the list with B short.
    await pick(h, w, f1.pickListId!, barcodes(s), [a]);
    await h.http().post(`/api/v1/admin/wms/pick-lists/${f1.pickListId}/complete`).set(w.sup.auth).expect(200);
    await h.drainEvents();
    const pkg = await pack(h, w, f1.pickListId!, f1.id, [{ skuId: a, qty: 1 }]);
    await bookAndDispatch(h, w, f1.id, pkg);

    let now = await order(h, w, placed.orderId);
    expect(now.status).toBe('partially_shipped');
    expect(now.lines.find((l) => l.skuId === a)!.status).toBe('shipped');
    expect(now.lines.find((l) => l.skuId === b)!.status).toBe('confirmed');
    expect((await fulfilment(h, w, f1.id)).status).toBe('handed_over');
    const shipped = (await events(h, 'om.fulfilment.shipped', f1.id))[0]!.payload;
    expect(shipped).toMatchObject({
      fulfilmentLocationId: w.org.locations.wh,
      locationId: w.org.locations.wh,
      lines: [expect.objectContaining({ skuId: a, qty: 1 })],
    });
    expect(shipped.businessDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(await reservationOf(now.lines.find((l) => l.skuId === b)!.id)).toMatchObject({ status: 'active' });

    // B turns up: a second fulfilment ships it.
    const f2 = await h.http().post(`${A}/fulfilments`).set(w.ecom.auth).send({ orderId: placed.orderId });
    expect(f2.status, JSON.stringify(f2.body)).toBe(201);
    const f2b = f2.body[0] as { id: string; pickListId: string };
    await pick(h, w, f2b.pickListId, barcodes(s));
    const pkg2 = await pack(h, w, f2b.pickListId, f2b.id, [{ skuId: b, qty: 2 }]);
    await bookAndDispatch(h, w, f2b.id, pkg2);
    now = await order(h, w, placed.orderId);
    expect(now.status).toBe('shipped');
    expect(now.lines.every((l) => l.status === 'shipped')).toBe(true);
    const shipMsgs = (await messages(h, placed.orderId)).filter((m) => m.code === 'OMS_ORDER_SHIPPED');
    expect(shipMsgs).toHaveLength(2); // told per fulfilment
  });
});

/** Fail delivery three times; the parcel goes back to the warehouse and is received there. */
async function failThriceAndReceive(
  s: SellableStyle,
  placed: { orderId: string },
  skuId: string,
  awb: string,
) {
  for (const reason of ['customer not available', 'address not found', 'refused'])
    await courierEvent(h, awb, 'delivery_failed', reason);
  await h.drainEvents();
  const o = await order(h, w, placed.orderId);
  const f = await fulfilment(h, w, o.fulfilments[0]!.id);
  expect(f.status).toBe('rto_initiated');
  // The warehouse takes the parcel in on the RTO receipt.
  const rc = f.rtoReceiptId!;
  await h
    .http()
    .post(`/api/v1/store/wms/receipts/${rc}/scan`)
    .set(w.op.auth)
    .set(idem())
    .send({ barcode: s.skus.find((k) => k.id === skuId)!.primaryBarcode, qty: '1' })
    .expect(200);
  const done = await h.http().post(`/api/v1/admin/wms/receipts/${rc}/complete`).set(w.sup.auth).send({});
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  await h.drainEvents();
  return f;
}

describe('AC-38 order messages per channel', () => {
  it('AC-38 sends confirmed, shipped, out-for-delivery and delivered on WhatsApp; return received and refund issued on Email', async () => {
    const s = await sellableStyle(h, w, '1300');
    const a = s.skus[0]!.id;
    await stockAt(h, a, w.org.locations.wh, 6);

    // WhatsApp customer: delivered order.
    const wa = await guestOrder(h, [{ skuId: a, qty: 1 }]);
    await pay(h, wa.gatewayOrderRef);
    const { fulfilmentId, awb } = await shipAll(s, wa.orderId, [{ skuId: a, qty: 1 }]);
    await courierEvent(h, awb, 'in_transit');
    await courierEvent(h, awb, 'out_for_delivery');
    await courierEvent(h, awb, 'delivered');
    await h.drainEvents();
    const waMsgs = await messages(h, wa.orderId);
    expect(waMsgs.map((m) => m.code)).toEqual([
      'OMS_ORDER_CONFIRMED',
      'OMS_ORDER_SHIPPED',
      'OMS_OUT_FOR_DELIVERY',
      'OMS_DELIVERED',
    ]);
    expect(waMsgs.every((m) => m.channel === 'whatsapp' && m.recipient === wa.phone)).toBe(true);
    expect((await order(h, w, wa.orderId)).status).toBe('delivered');
    // CRM earns on delivered: the payload carries what crm/index.ts reads.
    expect((await events(h, 'om.fulfilment.delivered', fulfilmentId))[0]!.payload).toMatchObject({
      customerId: expect.any(String),
      fulfilmentId,
      netPaidAmount: '1300.00',
      pointsEligibleAmount: '1300.00',
    });

    // Email customer: the parcel comes back (RTO) and is refunded.
    const em = await guestOrder(h, [{ skuId: a, qty: 1 }], {
      email: 'neha@example.com',
      preferredChannel: 'email',
    });
    await pay(h, em.gatewayOrderRef);
    const shipped = await shipAll(s, em.orderId, [{ skuId: a, qty: 1 }]);
    await failThriceAndReceive(s, em, a, shipped.awb);
    const emMsgs = await messages(h, em.orderId);
    const six = ['OMS_ORDER_CONFIRMED', 'OMS_ORDER_SHIPPED', 'OMS_RETURN_RECEIVED', 'OMS_REFUND_ISSUED'];
    for (const code of six) expect(emMsgs.find((m) => m.code === code)).toMatchObject({ channel: 'email' });
    expect(emMsgs.every((m) => m.channel === 'email' && m.recipient === 'neha@example.com')).toBe(true);
    // All six templates exist on both channels.
    const tpl = await h.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM msg.template WHERE status = 'approved' AND code = ANY($1)`,
      [
        [
          'OMS_ORDER_CONFIRMED',
          'OMS_ORDER_SHIPPED',
          'OMS_OUT_FOR_DELIVERY',
          'OMS_DELIVERED',
          'OMS_RETURN_RECEIVED',
          'OMS_REFUND_ISSUED',
        ],
      ],
    );
    expect(tpl[0]!.n).toBe(12);
  });
});

describe('AC-40 failed deliveries and RTO', () => {
  it('AC-40 raises an exception per failed attempt, goes to RTO after the third and is received back at the warehouse', async () => {
    const s = await sellableStyle(h, w, '1700');
    const a = s.skus[1]!.id;
    await stockAt(h, a, w.org.locations.wh, 4);
    const placed = await guestOrder(h, [{ skuId: a, qty: 1 }]);
    await pay(h, placed.gatewayOrderRef);
    const { fulfilmentId, awb } = await shipAll(s, placed.orderId, [{ skuId: a, qty: 1 }]);
    expect((await onHand(a)).available).toBe(3);

    await courierEvent(h, awb, 'out_for_delivery');
    await courierEvent(h, awb, 'delivery_failed', 'customer not available');
    let f = await fulfilment(h, w, fulfilmentId);
    expect(f).toMatchObject({ status: 'delivery_failed', attemptCount: 1 });
    await courierEvent(h, awb, 'out_for_delivery');
    await courierEvent(h, awb, 'delivery_failed', 'door locked');
    f = await fulfilment(h, w, fulfilmentId);
    expect(f).toMatchObject({ status: 'delivery_failed', attemptCount: 2, rtoReceiptId: null });
    await courierEvent(h, awb, 'delivery_failed', 'refused');
    f = await fulfilment(h, w, fulfilmentId);
    expect(f).toMatchObject({ status: 'rto_initiated', attemptCount: 3 });
    expect(f.rtoReceiptId).toBeTruthy();
    // A fourth failure report changes nothing.
    await courierEvent(h, awb, 'delivery_failed', 'late duplicate');
    expect((await fulfilment(h, w, fulfilmentId)).attemptCount).toBe(3);

    const ex = await h.db.query<{ exception_type: string; status: string }>(
      `SELECT e.exception_type, e.status FROM ctl.exception e JOIN om.delivery_attempt a ON a.id = e.source_id
       WHERE e.source_type = 'om.delivery_attempt' AND a.fulfilment_id = $1`,
      [fulfilmentId],
    );
    expect(ex).toHaveLength(3);
    expect(ex.every((e) => e.exception_type === 'failed_delivery' && e.status === 'open')).toBe(true);
    expect(await events(h, 'om.fulfilment.delivery_failed', fulfilmentId)).toHaveLength(3);

    // Received back at the warehouse (WMS RTO receipt → INV rto_receipt into quarantine).
    const rc = f.rtoReceiptId!;
    await h
      .http()
      .post(`/api/v1/store/wms/receipts/${rc}/scan`)
      .set(w.op.auth)
      .set(idem())
      .send({ barcode: s.skus[1]!.primaryBarcode, qty: '1' })
      .expect(200);
    await h.http().post(`/api/v1/admin/wms/receipts/${rc}/complete`).set(w.sup.auth).send({}).expect(200);
    await h.drainEvents();
    expect((await fulfilment(h, w, fulfilmentId)).status).toBe('rto_received');
    const mv = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM inv.stock_movement WHERE movement_type = 'rto_receipt' AND sku_id = $1`,
      [a],
    );
    expect(mv!.n).toBe(1);
    const o = await order(h, w, placed.orderId);
    expect(o.lines[0]!.status).toBe('returned');
    expect(o.status).toBe('closed');
    expect(o.paymentStatus).toBe('refunded'); // free shipping (OD-21), so the goods are the whole payment
    expect(await events(h, 'om.fulfilment.rto_received', fulfilmentId)).toHaveLength(1);

    const report = await h.http().get(`${A}/reports/failed-deliveries`).set(w.ecom.auth).expect(200);
    expect(report.body.find((r: { awbNo: string }) => r.awbNo === awb)).toMatchObject({ attemptCount: 3 });
  });
});

describe('customer OTP sign-in', () => {
  it('signs in by phone, creating the account on first use', async () => {
    const ph = phone();
    const r = await h.http().post(`${C}/auth/otp/request`).send({ phone: ph }).expect(200);
    const code = await otpCode(h, r.body.challengeId);
    const v = await h
      .http()
      .post(`${C}/auth/otp/verify`)
      .send({ phone: ph, challengeId: r.body.challengeId, code, firstName: 'Kiran' })
      .expect(200);
    expect(v.body).toMatchObject({ created: true, customerToken: expect.any(String) });
    const bad = await h.http().get(`${C}/me`).set({ Authorization: 'Bearer nonsense' });
    expect(bad.status).toBe(401);
  });
});
