import { uuidv7 } from '@enzi/domain-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LoyaltyService } from '../src/modules/crm/index.js';
import { StockService } from '../src/modules/inv/index.js';
import { StoreCreditService } from '../src/modules/rtn/index.js';
import { RequestContext } from '../src/platform/context/request-context.js';
import { enrolInStore, enrolOnline, phone, verifiedRedeemOtp } from './support/crm.js';
import { Harness } from './support/harness.js';
import {
  A,
  C,
  events,
  idem,
  type OmsWorld,
  omsWorld,
  order,
  pay,
  type SellableStyle,
  sellableStyle,
  stockAt,
} from './support/oms.js';
import * as pos from './support/pos.js';
import { deliveredOrder, getReturn, R, receiveReturn, signIn } from './support/rtn.js';

const h = new Harness();
let w: OmsWorld;
let s: SellableStyle;
let loyalty: LoyaltyService;
let credit: StoreCreditService;

const points = async (customerId: string) => (await loyalty.summary(customerId)).points!.points;
const barcode = (skuId: string) => s.skus.find((k) => k.id === skuId)!.primaryBarcode;
const onHand = (skuId: string) => h.app.get(StockService).onHand(skuId, w.org.locations.wh);

async function requestReturn(auth: Record<string, string>, orderNo: string, body: Record<string, unknown>) {
  return h
    .http()
    .post(`${C}/me/orders/${orderNo}/returns`)
    .set(auth)
    .set(idem())
    .send({ unwornWithTags: true, ...body });
}

beforeAll(async () => {
  await h.start();
  w = await omsWorld(h);
  loyalty = h.app.get(LoyaltyService);
  credit = h.app.get(StoreCreditService);
  const crm = await h.user([{ role: 'CRM_MANAGER' }]);
  await h
    .http()
    .post('/api/v1/admin/crm/programme-rules')
    .set(crm.auth)
    .send({
      earnPointsPerInr: '0.01',
      redeemInrPerPoint: '1',
      maxRedeemPctOfBill: '50',
      expiryMonths: 12,
      expiryReminderDays: 30,
      foundingMemberLimitN: 0,
      foundingTierCode: 'FOUNDING',
      defaultTierCode: 'MEMBER',
      birthdayOfferBenefit: { type: 'percent_off', value: 10 },
    })
    .expect(201);
  s = await sellableStyle(h, w, '1300');
  for (const k of s.skus) await stockAt(h, k.id, w.org.locations.wh, 20);
}, 180_000);
afterAll(() => h.stop());

describe('AC-32 online return to store credit', () => {
  it('AC-32 an online return refunds only to store credit with no fee, and the earned points are reversed', async () => {
    const ph = phone();
    await enrolOnline(h, ph);
    const auth = await signIn(h, ph);
    const a = s.skus[0]!.id;
    const d = await deliveredOrder(h, w, s, auth, [{ skuId: a, qty: 2 }]);
    const earned = await points(d.customerId);
    expect(earned).toBe(26); // 2 × 1300 × 0.01

    const line = d.lines[0]!;
    const res = await requestReturn(auth, d.orderNo, {
      lines: [{ orderLineId: line.id, qty: 1, reasonCode: 'SIZE' }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    // Within the window and condition: approved at once, reverse pickup booked, the warehouse expects the item.
    expect(res.body).toMatchObject({
      status: 'awaiting_item',
      channel: 'online',
      feeAmount: '0.0000',
      refundMethod: 'store_credit',
      policyBreaches: [],
    });
    expect(res.body.pickupAwb).toBeTruthy();
    expect(res.body.receiptId).toBeTruthy();
    // Not more than sold minus already on a return.
    const over = await requestReturn(auth, d.orderNo, {
      lines: [{ orderLineId: line.id, qty: 2, reasonCode: 'SIZE' }],
    });
    expect(over.body.code).toBe('RTN_RETURN_QTY_EXCEEDED');
    // Another customer cannot return this order.
    const other = await signIn(h, phone());
    expect(
      (
        await requestReturn(other, d.orderNo, {
          lines: [{ orderLineId: line.id, qty: 1, reasonCode: 'SIZE' }],
        })
      ).status,
    ).toBe(404);

    await receiveReturn(h, w, res.body.receiptId, [{ barcode: barcode(a), qty: 1 }]);
    let r = await getReturn(h, w, res.body.id);
    expect(r.status).toBe('received');
    expect(r.lines[0]!.qtyReceived).toBe(1);
    expect((await h.http().post(`${R}/returns/${r.id}/complete`).set(w.op.auth)).body.code).toBe(
      'RTN_NOT_INSPECTED',
    );
    const insp = await h
      .http()
      .post(`${R}/returns/${r.id}/inspect`)
      .set(w.op.auth)
      .send({ lines: [{ lineId: r.lines[0]!.id, outcome: 'resaleable' }] });
    expect(insp.status, JSON.stringify(insp.body)).toBe(200);
    const done = await h.http().post(`${R}/returns/${r.id}/complete`).set(w.op.auth);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ status: 'completed', creditAmount: '1300.0000', feeAmount: '0.0000' });
    await h.drainEvents();

    // Store credit only: one issue entry for the full net price, no fee, nothing else refunded.
    const sc = await h.http().get(`${C}/me/store-credit`).set(auth).expect(200);
    expect(sc.body.balance).toBe('1300.00');
    expect(sc.body.entries).toEqual([
      expect.objectContaining({
        entryType: 'issue',
        amount: '1300.0000',
        sourceType: 'rtn.return',
        sourceId: r.id,
      }),
    ]);
    const o = await order(h, w, d.orderId);
    expect(o.paymentStatus).toBe('paid');
    expect(o.refundedTotal).toBe('0.0000');
    // Earned points on the returned value are reversed (CRM from rtn.return.completed).
    expect(await points(d.customerId)).toBe(earned - 13);
    const ev = (await events(h, 'rtn.return.completed', r.id))[0]!.payload;
    expect(ev).toMatchObject({
      customerId: d.customerId,
      originalSourceType: 'om.fulfilment',
      originalSourceId: d.fulfilmentId,
      returnedAmount: '1300.00',
      feeAmount: '0.00',
      refundMethod: 'store_credit',
    });
    // Return received / refund issued order messages (AC-38).
    const msgs = await h.db.query<{ code: string }>(
      `SELECT t.code FROM msg.message m JOIN msg.template t ON t.id = m.template_id
       WHERE m.related_type = 'om.online_order' AND m.related_id = $1`,
      [d.orderId],
    );
    expect(msgs.map((m) => m.code)).toEqual(
      expect.arrayContaining(['OMS_RETURN_RECEIVED', 'OMS_REFUND_ISSUED']),
    );

    // The second unit: once both are back, the order line is returned and the order closes.
    const second = await requestReturn(auth, d.orderNo, {
      lines: [{ orderLineId: line.id, qty: 1, reasonCode: 'CHANGED_MIND' }],
    });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    await receiveReturn(h, w, second.body.receiptId, [{ barcode: barcode(a), qty: 1 }]);
    r = await getReturn(h, w, second.body.id);
    await h
      .http()
      .post(`${R}/returns/${r.id}/inspect`)
      .set(w.op.auth)
      .send({ lines: [{ lineId: r.lines[0]!.id, outcome: 'damaged' }] })
      .expect(200);
    await h.http().post(`${R}/returns/${r.id}/complete`).set(w.op.auth).expect(200);
    await h.drainEvents();
    expect((await credit.view(d.customerId)).balance).toBe('2600.00');
    const after = await order(h, w, d.orderId);
    expect(after.lines[0]!.status).toBe('returned');
    expect(after.status).toBe('closed');
    expect(await points(d.customerId)).toBe(0);
  });

  it('waits for E-commerce Ops when the request is outside the policy (OD-41 condition)', async () => {
    const auth = await signIn(h, phone());
    const d = await deliveredOrder(h, w, s, auth, [{ skuId: s.skus[1]!.id, qty: 1 }]);
    const res = await requestReturn(auth, d.orderNo, {
      unwornWithTags: false,
      pickupMethod: 'self_ship',
      lines: [{ orderLineId: d.lines[0]!.id, qty: 1, reasonCode: 'SIZE' }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ status: 'requested', policyBreaches: ['condition'], receiptId: null });
    // Warehouse staff cannot approve it.
    expect((await h.http().post(`${R}/returns/${res.body.id}/approve`).set(w.op.auth).send({})).status).toBe(
      403,
    );
    const ok = await h
      .http()
      .post(`${R}/returns/${res.body.id}/approve`)
      .set(w.ecom.auth)
      .send({ note: 'Tags in bag' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ status: 'awaiting_item', pickupAwb: null });
    expect(ok.body.receiptId).toBeTruthy();
    // The customer sees it on the order.
    const mine = await h.http().get(`${C}/me/orders/${d.orderNo}/returns`).set(auth).expect(200);
    expect(mine.body).toEqual([expect.objectContaining({ id: res.body.id, status: 'awaiting_item' })]);
  });
});

describe('AC-33 online exchange', () => {
  it('AC-33 the replacement is held and does not ship before the return is received and inspected', async () => {
    const auth = await signIn(h, phone());
    const [small, medium] = [s.skus[0]!.id, s.skus[1]!.id];
    const d = await deliveredOrder(h, w, s, auth, [{ skuId: small, qty: 1 }]);
    const res = await requestReturn(auth, d.orderNo, {
      lines: [{ orderLineId: d.lines[0]!.id, qty: 1, reasonCode: 'SIZE', exchangeSkuId: medium }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.exchange).toMatchObject({ status: 'on_hold', holdUntilReturnReceived: true });
    const replacementId = res.body.exchange.replacementId as string;

    const held = async () => {
      const o = await order(h, w, replacementId);
      expect(o.lines.every((l) => l.status === 'pending_payment' && !l.reservationId)).toBe(true);
      expect(o.fulfilments).toEqual([]);
      const f = await h.http().post(`${A}/fulfilments`).set(w.ecom.auth).send({ orderId: replacementId });
      expect(f.body.code).toBe('OMS_NOTHING_TO_FULFIL');
    };
    await held();
    expect((await order(h, w, replacementId)).lines[0]!.skuId).toBe(medium);

    // Received but not yet inspected: still held.
    await receiveReturn(h, w, res.body.receiptId, [{ barcode: barcode(small), qty: 1 }]);
    await held();
    const r = await getReturn(h, w, res.body.id);
    await h
      .http()
      .post(`${R}/returns/${r.id}/inspect`)
      .set(w.op.auth)
      .send({ lines: [{ lineId: r.lines[0]!.id, outcome: 'resaleable' }] })
      .expect(200);
    await held();

    // Completed after inspection: released to the warehouse; the value went into the replacement, not store credit.
    const done = await h.http().post(`${R}/returns/${r.id}/complete`).set(w.op.auth);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ status: 'completed', creditAmount: '0.0000' });
    expect(done.body.exchange.status).toBe('released');
    const o = await order(h, w, replacementId);
    expect(o.status).toBe('confirmed');
    expect(o.paymentStatus).toBe('paid');
    expect(o.lines[0]).toMatchObject({ status: 'allocated', skuId: medium });
    expect(o.fulfilments).toHaveLength(1);
    expect(o.fulfilments[0]!.pickListId).toBeTruthy();
    expect((await credit.view(d.customerId)).balance).toBe('0.00');
  });

  it('a rejected inspection gives no credit, opens a CS case and cancels the held exchange', async () => {
    const auth = await signIn(h, phone());
    const [small, large] = [s.skus[0]!.id, s.skus[2]!.id];
    const d = await deliveredOrder(h, w, s, auth, [{ skuId: small, qty: 1 }]);
    const res = await requestReturn(auth, d.orderNo, {
      lines: [{ orderLineId: d.lines[0]!.id, qty: 1, reasonCode: 'SIZE', exchangeSkuId: large }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await receiveReturn(h, w, res.body.receiptId, [{ barcode: barcode(small), qty: 1 }]);
    const damagedBefore = (await onHand(small)).damaged;
    const r = await getReturn(h, w, res.body.id);
    await h
      .http()
      .post(`${R}/returns/${r.id}/inspect`)
      .set(w.op.auth)
      .send({ lines: [{ lineId: r.lines[0]!.id, outcome: 'rejected', note: 'Worn, tags removed' }] })
      .expect(200);
    // The item goes back to the customer: it does not stay in ENZI stock.
    expect((await onHand(small)).damaged).toBe(damagedBefore);
    const cs = await h.db.query<{ case_type: string; customer_id: string }>(
      `SELECT case_type, customer_id FROM cs."case" WHERE related_type = 'rtn.return' AND related_id = $1`,
      [r.id],
    );
    expect(cs).toEqual([{ case_type: 'return_query', customer_id: d.customerId }]);

    const done = await h.http().post(`${R}/returns/${r.id}/complete`).set(w.op.auth);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ status: 'rejected', creditAmount: '0.0000' });
    expect(done.body.exchange.status).toBe('cancelled');
    expect((await order(h, w, res.body.exchange.replacementId)).status).toBe('cancelled');
    expect((await credit.view(d.customerId)).balance).toBe('0.00');
    expect(await events(h, 'rtn.return.completed', r.id)).toEqual([]);
  });
});

describe('store credit from OMS cancellations and expiry', () => {
  it('books the OMS cancellation refund (store credit by default) once', async () => {
    const auth = await signIn(h, phone());
    const cart = await h
      .http()
      .post(`${C}/cart`)
      .set(auth)
      .set(idem())
      .send({ lines: [{ skuId: s.skus[2]!.id, qty: 1 }] });
    const co = await h
      .http()
      .post(`${C}/checkout`)
      .set(auth)
      .set(idem())
      .send({
        cartToken: cart.body.cartToken,
        shipTo: { name: 'A', line1: 'B', city: 'Mumbai', stateCode: '27', postalCode: '400050' },
        paymentMethod: 'upi',
      })
      .expect(201);
    await pay(h, co.body.payment.gatewayOrderRef);
    const lineId = co.body.order.lines[0].id as string;
    await h
      .http()
      .post(`${C}/me/orders/${co.body.order.orderNo}/lines/${lineId}/cancel`)
      .set(auth)
      .set(idem())
      .send({})
      .expect(200);
    await h.drainEvents();
    const sc = await h.http().get(`${C}/me/store-credit`).set(auth).expect(200);
    expect(sc.body.balance).toBe(Number(co.body.payment.amount).toFixed(2));
    expect(sc.body.entries).toHaveLength(1);
    expect(sc.body.entries[0]).toMatchObject({ entryType: 'issue', sourceType: 'om.cancellation' });
  });

  it('expires credit past its validity (OD-42) for what is still unspent', async () => {
    const auth = await signIn(h, phone());
    const me = await h.http().get(`${C}/me`).set(auth).expect(200);
    const customerId = me.body.customer.id as string;
    const src = { type: 'test.credit', id: uuidv7() };
    await RequestContext.asSystem(() => credit.issue(customerId, '500', src));
    await RequestContext.asSystem(() =>
      credit.issue(customerId, '200', { type: 'test.credit', id: uuidv7() }),
    );
    await RequestContext.asSystem(() =>
      credit.redeem(customerId, '120', { type: 'test.sale', id: uuidv7() }),
    );
    // The 500 credit ran out yesterday (set directly: validity is OD-42, no expiry by default).
    await h.db.query(
      `UPDATE rtn.store_credit_entry SET expires_on = current_date - 1 WHERE source_type = $1 AND source_id = $2`,
      [src.type, src.id],
    );
    await h.runJob('rtn.store_credit_expiry');
    const v = await credit.view(customerId);
    // Spending takes the expiring credit first: 500 − 120 = 380 expires; the 200 stays.
    expect(v.balance).toBe('200.00');
    expect(v.entries[0]).toMatchObject({ entryType: 'expire', amount: '-380.0000' });
    await h.runJob('rtn.store_credit_expiry');
    expect((await credit.view(customerId)).balance).toBe('200.00');
  });
});

describe('store returns and store credit at the POS', () => {
  let p: pos.PosWorld;
  let skus: { id: string; barcode: string }[];
  let sessionId: string;
  let ph: string;
  let customerId: string;
  const complete = (saleId: string) =>
    pos.post(h, p.staff, `/sales/${saleId}/complete`, { clientTimestamp: pos.now() }, p.device);

  beforeAll(async () => {
    p = await pos.posWorld(h);
    skus = (await pos.sellableStyle(h, p)).skus;
    sessionId = await pos.openSession(h, p);
    ph = phone();
    customerId = (await enrolInStore(h, p.staff, p.org.locations.mum, ph)).customer.id;
  }, 180_000);

  it('AC-32 a store return refunds to store credit with no fee, reverses earned points and restores redeemed points', async () => {
    // Sale 1 (cash): earns 18 points on 1890.
    const s1 = await pos.cart(h, p, sessionId);
    await pos.post(h, p.staff, `/sales/${s1}/customer`, { phone: ph }).expect(200);
    await pos.post(h, p.staff, `/sales/${s1}/lines`, { skuId: skus[0]!.id, qty: 2 }).expect(200);
    await pos.post(h, p.staff, `/sales/${s1}/payments`, { tenderType: 'cash', tendered: '1890' }).expect(200);
    expect((await complete(s1)).status).toBe(200);
    await h.drainEvents();
    expect(await points(customerId)).toBe(18);

    // Sale 2: 10 points + cash for one unit at 945; earns on the cash part (935 → 9 points).
    const s2 = await pos.cart(h, p, sessionId);
    await pos.post(h, p.staff, `/sales/${s2}/customer`, { phone: ph }).expect(200);
    await pos.post(h, p.staff, `/sales/${s2}/lines`, { skuId: skus[1]!.id, qty: 1 }).expect(200);
    const otp = await verifiedRedeemOtp(h, p.staff, ph);
    await pos
      .post(h, p.staff, `/sales/${s2}/payments`, { tenderType: 'points', points: 10, otpChallengeId: otp })
      .expect(200);
    await pos.post(h, p.staff, `/sales/${s2}/payments`, { tenderType: 'cash', tendered: '935' }).expect(200);
    const done2 = await complete(s2);
    expect(done2.status, JSON.stringify(done2.body)).toBe(200);
    await h.drainEvents();
    expect(await points(customerId)).toBe(18 - 10 + 9);

    // Return sale 2 at the counter.
    const ret = await pos.post(h, p.staff, '/returns', { sessionId, originalSaleId: s2 }).expect(201);
    const l = await pos
      .post(h, p.staff, `/returns/${ret.body.id}/lines`, {
        originalSaleLineId: done2.body.lines[0].id,
        qty: 1,
        reasonCode: 'SIZE',
        inspectionOutcome: 'resaleable',
      })
      .expect(200);
    expect(l.body.lines).toHaveLength(1);
    const rd = await complete(ret.body.id);
    expect(rd.status, JSON.stringify(rd.body)).toBe(200);
    const refund = Number(rd.body.refundAmount).toFixed(2);
    await h.drainEvents();

    // RTN recorded the store return, issued the refund as store credit and moved the points once.
    const list = await h
      .http()
      .get(`${R}/returns`)
      .query({ customerId, channel: 'store' })
      .set(p.manager.auth)
      .expect(200);
    expect(list.body).toEqual([
      expect.objectContaining({
        status: 'completed',
        feeAmount: '0.0000',
        creditAmount: Number(refund).toFixed(4),
      }),
    ]);
    expect(await credit.balance(customerId)).toBe(refund);
    // 9 earned points reversed, 10 redeemed points restored.
    expect(await points(customerId)).toBe(18);
    const ev = (await events(h, 'rtn.return.completed', list.body[0].id))[0]!.payload;
    expect(ev).toMatchObject({
      originalSourceType: 'pos.sale',
      originalSourceId: s2,
      restorePoints: 10,
      channel: 'store',
    });
    // Replaying the POS event changes nothing.
    await h.db.query(
      `UPDATE intg.event_delivery SET status = 'pending', next_attempt_at = now()
       WHERE subscriber = 'rtn.store_return' AND event_id IN (SELECT id FROM intg.outbox_event WHERE aggregate_id = $1)`,
      [ret.body.id],
    );
    await h.drainEvents();
    expect(await credit.balance(customerId)).toBe(refund);
  });

  it('redeems store credit as a POS tender through the store-credit port', async () => {
    const balance = await credit.balance(customerId);
    expect(Number(balance)).toBeGreaterThan(500);
    const sale = await pos.cart(h, p, sessionId);
    await pos.post(h, p.staff, `/sales/${sale}/customer`, { phone: ph }).expect(200);
    await pos.post(h, p.staff, `/sales/${sale}/lines`, { skuId: skus[2]!.id, qty: 1 }).expect(200);
    const tooMuch = await pos.post(h, p.staff, `/sales/${sale}/payments`, {
      tenderType: 'store_credit',
      amount: (Number(balance) + 1).toFixed(2),
    });
    expect(tooMuch.body.code).toBe('POS_STORE_CREDIT_INSUFFICIENT');
    await pos
      .post(h, p.staff, `/sales/${sale}/payments`, { tenderType: 'store_credit', amount: '500' })
      .expect(200);
    await pos
      .post(h, p.staff, `/sales/${sale}/payments`, { tenderType: 'cash', tendered: '445' })
      .expect(200);
    const done = await complete(sale);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const tender = done.body.payments.find((x: { tenderType: string }) => x.tenderType === 'store_credit');
    expect(tender).toMatchObject({ status: 'approved', storeCreditEntryId: expect.any(String) });
    expect(await credit.balance(customerId)).toBe((Number(balance) - 500).toFixed(2));
    const v = await credit.view(customerId);
    expect(v.entries[0]).toMatchObject({
      id: tender.storeCreditEntryId,
      entryType: 'redeem',
      amount: '-500.0000',
      sourceType: 'pos.sale',
      sourceId: sale,
    });
    expect((await events(h, 'rtn.store_credit.redeemed', v.accountId!)).at(-1)!.payload).toMatchObject({
      customerId,
      amount: '500.00',
      sourceId: sale,
    });
    // The Back Office store-credit view and the liability report.
    const bo = await h.http().get(`${R}/store-credit/${customerId}`).set(p.fc.auth).expect(200);
    expect(bo.body.balance).toBe(v.balance);
    const liab = await h.http().get(`${R}/reports/store-credit-liability`).set(p.fc.auth).expect(200);
    expect(liab.body.outstanding[0]).toMatchObject({ currency: 'INR' });
  });
});
