import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LoyaltyService } from '../src/modules/crm/index.js';
import { StockService } from '../src/modules/inv/index.js';
import { enrolInStore, phone, verifiedRedeemOtp } from './support/crm.js';
import { Harness } from './support/harness.js';
import {
  cart,
  idem,
  now,
  openSession,
  type PosWorld,
  post,
  posWorld,
  register,
  sellableStyle,
} from './support/pos.js';

const h = new Harness();
let w: PosWorld;
let skus: { id: string; skuCode: string; barcode: string }[];
let sessionId: string;
let loyalty: LoyaltyService;

const complete = (saleId: string, extra: Record<string, unknown> = {}, headers = w.device) =>
  post(h, w.staff, `/sales/${saleId}/complete`, { clientTimestamp: now(), ...extra }, headers);
const onHand = (skuId: string, status: 'available' | 'damaged' = 'available') =>
  h.app
    .get(StockService)
    .onHand(skuId, w.org.locations.mum)
    .then((o) => (status === 'available' ? o.available : o.damaged));
const event = async (type: string, aggregateId: string) =>
  (
    await h.db.one<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM intg.outbox_event WHERE event_type = $1 AND aggregate_id = $2`,
      [type, aggregateId],
    )
  )?.payload;

beforeAll(async () => {
  await h.start();
  w = await posWorld(h);
  loyalty = h.app.get(LoyaltyService);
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
  skus = (await sellableStyle(h, w)).skus;
  sessionId = await openSession(h, w);
}, 120_000);
afterAll(() => h.stop());

describe('AC-27 no discount or price override', () => {
  it('AC-27 refuses any discount, price or override field on every POS write', async () => {
    const saleId = await cart(h, w, sessionId);
    const attempts: [string, unknown][] = [
      [`/sales/${saleId}/lines`, { skuId: skus[0]!.id, qty: 1, unitPrice: '1' }],
      [`/sales/${saleId}/lines`, { skuId: skus[0]!.id, qty: 1, discountPct: 10 }],
      [`/sales/${saleId}/lines`, { skuId: skus[0]!.id, qty: 1, priceOverride: '500' }],
      [`/sales/${saleId}/payments`, { tenderType: 'cash', tendered: '100', discountAmount: '50' }],
      [`/sales/${saleId}/complete`, { clientTimestamp: now(), discount: { pct: 10 } }],
      ['/sales', { sessionId, markdown: true }],
    ];
    for (const [path, body] of attempts) {
      const r = await post(h, w.staff, path, body, w.device);
      expect(r.status, path).toBe(400);
      expect(r.body.code).toBe('POS_DISCOUNT_NOT_SUPPORTED');
    }
    // An unknown field of any other name is refused by the strict schemas.
    const odd = await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: skus[0]!.id, qty: 1, amount: '1' });
    expect(odd.status).toBe(400);
    // The price on the line is the list price from PIM.
    const ok = await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: skus[0]!.id, qty: 1 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.lines[0].unitPrice).toBe('1050.0000');
    // Neither the schema nor the permission catalogue has a discount / override capability.
    const cols = await h.db.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'pos'
         AND column_name ~ '(discount|override|manual_price|markdown)'`,
    );
    expect(cols).toEqual([]);
    const perms = await h.db.query(
      `SELECT code FROM iam.permission WHERE code LIKE 'pos.%' AND code ~ '(discount|override|price)'`,
    );
    expect(perms).toEqual([]);
    await h
      .http()
      .delete(`/api/v1/store/pos/sales/${saleId}/lines/${ok.body.lines[0].id}`)
      .set(w.staff.auth)
      .expect(200);
  });
});

describe('AC-28 online only', () => {
  it('AC-28 refuses offline / queued completions and keeps the cart; retries with the same key are safe', async () => {
    const saleId = await cart(h, w, sessionId);
    await post(h, w.staff, `/sales/${saleId}/lines`, { barcode: skus[1]!.barcode, qty: 1 }).expect(200);
    await post(h, w.staff, `/sales/${saleId}/payments`, { tenderType: 'cash', tendered: '1050' }).expect(200);
    const before = await onHand(skus[1]!.id);

    const queued = await complete(saleId, { offline: true });
    expect(queued.status).toBe(422);
    expect(queued.body.code).toBe('POS_OFFLINE_SALE_REJECTED');
    expect(queued.body.detail ?? queued.body.title).toBeDefined();
    const stale = await post(
      h,
      w.staff,
      `/sales/${saleId}/complete`,
      { clientTimestamp: new Date(Date.now() - 3600_000).toISOString() },
      w.device,
    );
    expect(stale.body.code).toBe('POS_OFFLINE_SALE_REJECTED');
    const header = await complete(saleId, {}, { ...w.device, 'X-Offline-Queued': '1' });
    expect(header.body.code).toBe('POS_OFFLINE_SALE_REJECTED');
    const noKey = await h
      .http()
      .post(`/api/v1/store/pos/sales/${saleId}/complete`)
      .set(w.staff.auth)
      .set(w.device)
      .send({ clientTimestamp: now() });
    expect(noKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const noDevice = await complete(saleId, {}, {});
    expect(noDevice.body.code).toBe('POS_DEVICE_REQUIRED');

    const still = await h.http().get(`/api/v1/store/pos/sales/${saleId}`).set(w.staff.auth).expect(200);
    expect(still.body.status).toBe('cart');
    expect(await onHand(skus[1]!.id)).toBe(before);
    const stored = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM pos.sale WHERE id = $1 AND status <> 'cart'`,
      [saleId],
    );
    expect(stored!.n).toBe(0);

    // Live completion with an Idempotency-Key; the till's retry with the same key replays the result.
    const key = idem();
    const body = { clientTimestamp: now() };
    const first = await h
      .http()
      .post(`/api/v1/store/pos/sales/${saleId}/complete`)
      .set(w.staff.auth)
      .set(w.device)
      .set(key)
      .send(body);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const retry = await h
      .http()
      .post(`/api/v1/store/pos/sales/${saleId}/complete`)
      .set(w.staff.auth)
      .set(w.device)
      .set(key)
      .send(body)
      .expect(200);
    expect(retry.body.invoiceNo).toBe(first.body.invoiceNo);
    expect(await onHand(skus[1]!.id)).toBe(before - 1);
  });
});

describe('W7 retail sale: effects on stock, loyalty and events', () => {
  let ph: string;
  let customerId: string;
  let firstSaleId: string;

  it('sells to a member at the member price: stock, GST invoice, receipt, event and points', async () => {
    ph = phone();
    const m = await enrolInStore(h, w.staff, w.org.locations.mum, ph);
    customerId = m.customer.id;
    const saleId = await cart(h, w, sessionId);
    firstSaleId = saleId;
    await post(h, w.staff, `/sales/${saleId}/lines`, { barcode: skus[0]!.barcode, qty: 2 }).expect(200);
    const withCustomer = await post(h, w.staff, `/sales/${saleId}/customer`, { phone: ph }).expect(200);
    expect(withCustomer.body.isMemberPriced).toBe(true);
    expect(withCustomer.body.lines[0].unitPrice).toBe('945.0000');
    expect(withCustomer.body.payableAmount).toBe('1890.0000');
    const before = await onHand(skus[0]!.id);

    const card = await post(h, w.staff, `/sales/${saleId}/payments`, {
      tenderType: 'card',
      amount: '1890',
    }).expect(200);
    const pid = card.body.payments[0].id;
    // A pending card blocks completion until the terminal answers.
    expect((await complete(saleId)).body.code).toBe('POS_PAYMENT_PENDING');
    await post(h, w.staff, `/sales/${saleId}/payments/${pid}/result`, {
      status: 'approved',
      terminalTxnRef: 'TXN-1',
      cardLast4: '4242',
    }).expect(200);
    const done = await complete(saleId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.status).toBe('completed');
    expect(done.body.invoiceNo).toMatch(/^I/);
    expect(done.body.taxAmount).toBe('90.0000'); // 1890 incl. 5% → taxable 1800
    expect(await onHand(skus[0]!.id)).toBe(before - 2);

    const rc = done.body.receipt;
    expect(rc.title).toBe('TAX INVOICE');
    expect(rc.seller.gstin).toBe(w.org.gstin);
    expect(rc.totals).toMatchObject({ cgst: '45.00', sgst: '45.00' });
    expect(rc.lines[0].hsnCode).toBeTruthy();
    expect(rc.member.memberNo).toBe(m.membership.memberNo);
    expect(rc.tenders[0]).toMatchObject({ tenderType: 'card', cardLast4: '4242' });

    const ev = await event('pos.sale.completed', saleId);
    expect(ev).toMatchObject({
      saleId,
      customerId,
      locationId: w.org.locations.mum,
      pointsEligibleAmount: '1890.00',
      invoiceNo: done.body.invoiceNo,
    });
    expect(ev!.businessDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(ev!.lines).toEqual([expect.objectContaining({ skuId: skus[0]!.id, qty: 2 })]);

    await h.drainEvents();
    const rule = await loyalty.currentRule();
    const expected = Math.floor(1890 * Number(rule.earn_points_per_inr));
    const sum = await loyalty.summary(customerId);
    expect(sum.points!.points).toBe(expected);
    // RPL reads the same event into its sales history.
    const hist = await h.db.one<{ qty: number }>(
      `SELECT sum(qty)::int AS qty FROM rpl.sales_history WHERE sku_id = $1 AND location_id = $2`,
      [skus[0]!.id, w.org.locations.mum],
    );
    expect(hist?.qty).toBe(2);
  });

  it('redeems points with an OTP as a split tender with cash (change and rounding)', async () => {
    await h.drainEvents(); // earlier sales' points must land before the balance is read
    const balance = (await loyalty.summary(customerId)).points!.points;
    expect(balance).toBeGreaterThanOrEqual(10);
    const saleId = await cart(h, w, sessionId);
    await post(h, w.staff, `/sales/${saleId}/customer`, { phone: ph }).expect(200);
    await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: skus[2]!.id, qty: 1 }).expect(200);
    const otp = await verifiedRedeemOtp(h, w.staff, ph);
    await post(h, w.staff, `/sales/${saleId}/payments`, {
      tenderType: 'points',
      points: 10,
      otpChallengeId: otp,
    }).expect(200);
    const cash = await post(h, w.staff, `/sales/${saleId}/payments`, {
      tenderType: 'cash',
      tendered: '1000',
    }).expect(200);
    const c = cash.body.payments.find((p: { tenderType: string }) => p.tenderType === 'cash');
    expect(c).toMatchObject({ amount: '935.0000', changeAmount: '65.0000' });
    const done = await complete(saleId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    // The earn for this sale may land asynchronously; drain it and count it, so only the redemption is asserted.
    await h.drainEvents();
    const earned = await h.db.one<{ p: number }>(
      `SELECT coalesce(sum(points), 0)::int AS p FROM crm.points_ledger WHERE source_id = $1 AND entry_type = 'earn'`,
      [saleId],
    );
    expect((await loyalty.summary(customerId)).points!.points).toBe(balance - 10 + earned!.p);
    const ev = await event('pos.sale.completed', saleId);
    expect(ev!.pointsEligibleAmount).toBe('935.00');
    expect(done.body.lines[0].pointsAllocatedValue).toBe('10.0000');
  });

  it("refuses store credit beyond the customer's balance (RTN ledger)", async () => {
    const saleId = await cart(h, w, sessionId);
    await post(h, w.staff, `/sales/${saleId}/customer`, { phone: ph }).expect(200);
    await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: skus[2]!.id, qty: 1 }).expect(200);
    const r = await post(h, w.staff, `/sales/${saleId}/payments`, {
      tenderType: 'store_credit',
      amount: '100',
    });
    expect(r.body.code).toBe('POS_STORE_CREDIT_INSUFFICIENT');
  });

  it('returns to store credit with a credit note and exchanges a size in one transaction', async () => {
    // Return 1 of the 2 units: resaleable, back to available stock; refund goes to store credit (RTN).
    const ret = await post(h, w.staff, '/returns', { sessionId, originalSaleId: firstSaleId }).expect(201);
    const orig = await h.http().get(`/api/v1/store/pos/sales/${firstSaleId}`).set(w.staff.auth).expect(200);
    const origLine = orig.body.lines[0].id;
    const over = await post(h, w.staff, `/returns/${ret.body.id}/lines`, {
      originalSaleLineId: origLine,
      qty: 3,
      reasonCode: 'SIZE',
    });
    expect(over.body.code).toBe('POS_RETURN_QTY_EXCEEDED');
    const r1 = await post(h, w.staff, `/returns/${ret.body.id}/lines`, {
      originalSaleLineId: origLine,
      qty: 1,
      reasonCode: 'SIZE',
    }).expect(200);
    expect((await complete(ret.body.id)).body.code).toBe('POS_INSPECTION_REQUIRED');
    await post(h, w.staff, `/returns/${ret.body.id}/inspect`, {
      lines: [{ lineId: r1.body.lines[0].id, outcome: 'resaleable' }],
    }).expect(200);
    const before = await onHand(skus[0]!.id);
    const done = await post(
      h,
      w.staff,
      `/returns/${ret.body.id}/complete`,
      { clientTimestamp: now() },
      w.device,
    );
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ saleType: 'return', refundAmount: '945.0000', invoiceNo: null });
    expect(done.body.creditNoteNo).toMatch(/^C/);
    expect(await onHand(skus[0]!.id)).toBe(before + 1);
    const ev = await event('pos.return.completed', ret.body.id);
    expect(ev).toMatchObject({
      customerId,
      locationId: w.org.locations.mum,
      originalSourceType: 'pos.sale',
      originalSourceId: firstSaleId,
      refundToStoreCredit: '945.0000',
      returnedAmount: '945.00',
    });
    expect(ev!.lines).toEqual([
      expect.objectContaining({ skuId: skus[0]!.id, qty: 1, inspectionOutcome: 'resaleable' }),
    ]);
    expect(await event('pos.sale.completed', ret.body.id)).toBeUndefined();

    // Exchange: the other unit comes back damaged, a different size goes out at the same price.
    const ex = await post(h, w.staff, '/returns', { sessionId, originalSaleId: firstSaleId }).expect(201);
    await post(h, w.staff, `/returns/${ex.body.id}/lines`, {
      originalSaleLineId: origLine,
      qty: 1,
      reasonCode: 'SIZE',
      inspectionOutcome: 'damaged',
    }).expect(200);
    const swap = await post(h, w.staff, `/sales/${ex.body.id}/lines`, { skuId: skus[1]!.id, qty: 1 }).expect(
      200,
    );
    expect(swap.body).toMatchObject({
      saleType: 'exchange',
      payableAmount: '0.0000',
      refundAmount: '0.0000',
    });
    const damagedBefore = await onHand(skus[0]!.id, 'damaged');
    const out = await onHand(skus[1]!.id);
    const exDone = await post(
      h,
      w.staff,
      `/returns/${ex.body.id}/complete`,
      { clientTimestamp: now() },
      w.device,
    );
    expect(exDone.status, JSON.stringify(exDone.body)).toBe(200);
    expect(exDone.body.invoiceNo).toBeTruthy();
    expect(exDone.body.creditNoteNo).toBeTruthy();
    expect(await onHand(skus[0]!.id, 'damaged')).toBe(damagedBefore + 1);
    expect(await onHand(skus[1]!.id)).toBe(out - 1);
    expect(await event('pos.sale.completed', ex.body.id)).toMatchObject({
      lines: [expect.objectContaining({ skuId: skus[1]!.id, qty: 1 })],
    });
    expect(await event('pos.return.completed', ex.body.id)).toBeTruthy();
    // Nothing left to return on the original sale.
    const again = await post(h, w.staff, '/returns', { sessionId, originalSaleId: firstSaleId }).expect(201);
    const none = await post(h, w.staff, `/returns/${again.body.id}/lines`, {
      originalSaleLineId: origLine,
      qty: 1,
      reasonCode: 'SIZE',
    });
    expect(none.body.code).toBe('POS_RETURN_QTY_EXCEEDED');
  });
});

describe('tenders, stock and void', () => {
  it('blocks new sales while an approved card payment is not completed', async () => {
    const saleId = await cart(h, w, sessionId);
    await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: skus[2]!.id, qty: 1 }).expect(200);
    const p = await post(h, w.staff, `/sales/${saleId}/payments`, {
      tenderType: 'upi',
      amount: '1050',
      status: 'approved',
      terminalTxnRef: 'UTR-1',
    }).expect(200);
    const blocked = await post(h, w.staff, '/sales', { sessionId });
    expect(blocked.body.code).toBe('POS_PENDING_CARD_PAYMENT');
    const lines = await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: skus[2]!.id, qty: 1 });
    expect(lines.body.code).toBe('POS_CARD_TENDER_APPROVED');
    await post(h, w.staff, `/sales/${saleId}/payments/${p.body.payments[0].id}/void`, {
      terminalVoidRef: 'V1',
    }).expect(200);
    await cart(h, w, sessionId);
  });

  it('blocks a sale that would take stock negative', async () => {
    const zero = (await sellableStyle(h, w, { stock: 0 })).skus;
    const saleId = await cart(h, w, sessionId);
    const add = await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: zero[0]!.id, qty: 1 }).expect(200);
    expect(add.body.stockWarning).toMatchObject({ free: 0, requested: 1 });
    await post(h, w.staff, `/sales/${saleId}/payments`, { tenderType: 'cash', tendered: '1050' }).expect(200);
    const r = await complete(saleId);
    expect(r.body.code).toBe('INV_NEGATIVE_STOCK');
    const s = await h.http().get(`/api/v1/store/pos/sales/${saleId}`).set(w.staff.auth).expect(200);
    expect(s.body.status).toBe('cart');
  });

  it('voids a completed sale with Store Manager approval and reverses stock', async () => {
    const saleId = await cart(h, w, sessionId);
    await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: skus[2]!.id, qty: 1 }).expect(200);
    await post(h, w.staff, `/sales/${saleId}/payments`, { tenderType: 'cash', tendered: '1050' }).expect(200);
    const before = await onHand(skus[2]!.id);
    await complete(saleId).expect(200);
    expect(await onHand(skus[2]!.id)).toBe(before - 1);
    const v = await post(h, w.staff, `/sales/${saleId}/void`, { reason: 'Wrong item scanned' }).expect(200);
    // Maker-checker: the cashier cannot approve the void.
    await h
      .http()
      .post(`/api/v1/admin/approvals/${v.body.approvalRequestId}/decision`)
      .set(w.staff.auth)
      .send({ decision: 'approve' })
      .expect(403);
    await h
      .http()
      .post(`/api/v1/admin/approvals/${v.body.approvalRequestId}/decision`)
      .set(w.manager.auth)
      .send({ decision: 'approve' })
      .expect(200);
    const s = await h.http().get(`/api/v1/store/pos/sales/${saleId}`).set(w.staff.auth).expect(200);
    expect(s.body.status).toBe('voided');
    expect(await onHand(skus[2]!.id)).toBe(before);
    expect(await event('pos.sale.voided', saleId)).toBeTruthy();
    const dup = await post(h, w.staff, `/sales/${saleId}/reprint`, {}).expect(200);
    expect(dup.body).toMatchObject({ duplicate: true, cancelled: true });
  });
});

describe('AC-30 cashier stock lookup', () => {
  it('AC-30 shows a SKU at every store and the warehouse from the till', async () => {
    const r = await h
      .http()
      .get(`/api/v1/store/pos/stock/group-enquiry?barcode=${skus[0]!.barcode}`)
      .set(w.staff.auth)
      .expect(200);
    const codes = (r.body.locations as { locationId: string }[]).map((l) => l.locationId);
    expect(codes).toEqual(
      expect.arrayContaining([w.org.locations.mum, w.org.locations.del, w.org.locations.wh]),
    );
  });
});

describe('AC-29 session close', () => {
  it('AC-29 blind count, difference per tender with a reason, result to HO with an exception', async () => {
    const reg = await register(h, w, w.org.locations.mum);
    const dev = { 'X-Device-Token': reg.deviceToken };
    const open = await h
      .http()
      .post(`/api/v1/store/pos/registers/${reg.registerId}/sessions/open`)
      .set(w.staff.auth)
      .set(dev)
      .set(idem())
      .send({ openingFloat: '1000' })
      .expect(201);
    const sid = open.body.id as string;
    const again = await h
      .http()
      .post(`/api/v1/store/pos/registers/${reg.registerId}/sessions/open`)
      .set(w.staff.auth)
      .set(dev)
      .set(idem())
      .send({ openingFloat: '1000' });
    expect(again.body.code).toBe('POS_SESSION_ALREADY_OPEN');
    const saleId = await cart(h, w, sid);
    await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: skus[2]!.id, qty: 1 }).expect(200);
    await post(h, w.staff, `/sales/${saleId}/payments`, { tenderType: 'cash', tendered: '1100' }).expect(200);
    await post(h, w.staff, `/sales/${saleId}/complete`, { clientTimestamp: now() }, dev).expect(200);

    await post(h, w.staff, `/sessions/${sid}/start-close`, {}).expect(200);
    expect((await post(h, w.staff, '/sales', { sessionId: sid })).body.code).toBe('POS_SESSION_NOT_OPEN');
    // Blind: expected amounts are hidden until the count is in.
    const hidden = await h.http().get(`/api/v1/store/pos/sessions/${sid}/expected`).set(w.staff.auth);
    expect(hidden.body.code).toBe('POS_COUNT_NOT_SUBMITTED');
    const view = await h.http().get(`/api/v1/store/pos/sessions/${sid}`).set(w.staff.auth).expect(200);
    expect(view.body.counts).toEqual([]);
    const counted = await post(h, w.staff, `/sessions/${sid}/counts`, {
      counts: [
        { tenderType: 'cash', countedAmount: '2000', denominations: { '500': 4 } },
        { tenderType: 'card', countedAmount: '0' },
        { tenderType: 'upi', countedAmount: '0' },
      ],
    }).expect(200);
    const cash = counted.body.counts.find((c: { tenderType: string }) => c.tenderType === 'cash');
    expect(cash).toMatchObject({
      expectedAmount: '2050.0000',
      countedAmount: '2000.0000',
      difference: '-50.0000',
    });
    const noReason = await post(h, w.staff, `/sessions/${sid}/close`, {});
    expect(noReason.status).toBe(422);
    expect(noReason.body.code).toBe('POS_DIFFERENCE_REASON_REQUIRED');
    const closed = await post(h, w.staff, `/sessions/${sid}/close`, {
      reasons: [{ tenderType: 'cash', reasonCode: 'SHORT', note: 'Change given twice' }],
    }).expect(200);
    expect(closed.body.status).toBe('closed');
    expect(closed.body.totalDifference).toBe('-50.0000');

    // Sent to HO: event, exception owned by the Store Manager, and the reconciliation list.
    const ev = await event('pos.session.closed', sid);
    expect(ev).toMatchObject({ locationId: w.org.locations.mum, totalDifference: '-50.00' });
    const ex = await h.db.one<{ exception_type: string; owner_user_id: string }>(
      `SELECT exception_type, owner_user_id FROM ctl.exception WHERE source_type = 'pos.session' AND source_id = $1`,
      [sid],
    );
    expect(ex).toMatchObject({ exception_type: 'session_cash_difference', owner_user_id: w.manager.id });
    const ho = await h
      .http()
      .get(`/api/v1/admin/pos/sessions?status=closed&locationId=${w.org.locations.mum}`)
      .set(w.fc.auth)
      .expect(200);
    expect(ho.body.map((s: { id: string }) => s.id)).toContain(sid);
    const notHo = await h
      .http()
      .post(`/api/v1/admin/pos/sessions/${sid}/reconcile`)
      .set(w.staff.auth)
      .send({ note: 'x' });
    expect(notHo.status).toBe(403);
    const rec = await h
      .http()
      .post(`/api/v1/admin/pos/sessions/${sid}/reconcile`)
      .set(w.fc.auth)
      .send({ note: 'Deposit matched to bank statement', bankDepositRef: 'DEP-1' })
      .expect(200);
    expect(rec.body.status).toBe('reconciled');
    expect(await event('pos.session.reconciled', sid)).toBeTruthy();
  });
});
