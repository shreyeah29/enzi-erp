import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReturnService } from '../src/modules/rtn/index.js';
import { phone } from './support/crm.js';
import { seedChart } from './support/fin.js';
import { Harness, uniq } from './support/harness.js';
import {
  bookAndDispatch,
  C,
  courierEvent,
  events,
  fulfilment,
  guestOrder,
  idem,
  omsWorld,
  type OmsWorld,
  order,
  pack,
  pay,
  pick,
  type SellableStyle,
  sellableStyle,
  stockAt,
} from './support/oms.js';
import { deliveredOrder, getReturn, R, receiveReturn, signIn } from './support/rtn.js';

/**
 * 0032: online returns, RTO and exchanges post their GST credit notes and refunds (§4.12 (c), §4.13, §6.8, §6.9).
 * For each flow: every journal balances, credit notes point at the invoice they reverse, and once the flow completes
 * the customer advance (and exchange clearing) of the order nets to zero while FIN's store-credit liability equals
 * what the RTN store-credit ledger issued for it.
 */
const h = new Harness();
let w: OmsWorld;
let s: SellableStyle;
let le: string;
let cnPrefix: string;

type Line = { line_role: string; debit: string; credit: string };
/**
 * Events published while handling earlier ones (receipt → RTO → refund; return → release → order paid) can be
 * picked up by another test file's dispatcher on the shared database: drain a few passes so cascades settle.
 */
async function settle() {
  for (let i = 0; i < 3; i++) await h.drainEvents();
}
const barcodes = () => new Map(s.skus.map((k) => [k.id, k.primaryBarcode]));
const barcode = (skuId: string) => s.skus.find((k) => k.id === skuId)!.primaryBarcode;

interface Doc {
  id: string;
  doc_no: string;
  doc_kind: string;
  total: string;
  taxable_value: string;
  original_tax_document_id: string | null;
  source_group_id: string | null;
  channel: string;
  status: string;
}
const docs = (where: string, params: unknown[]) =>
  h.db.query<Doc>(
    `SELECT id, doc_no, doc_kind, total::text, taxable_value::text, original_tax_document_id, source_group_id, channel, status
     FROM tax.tax_document WHERE ${where} ORDER BY created_at`,
    params,
  );
const invoiceOf = async (fulfilmentId: string) =>
  (
    await docs(`source_type = 'om.fulfilment' AND source_id = $1 AND doc_kind = 'tax_invoice'`, [
      fulfilmentId,
    ])
  )[0]!;

/** Journals of the online orders: advances, cancellations, invoices and credit notes (source_group_id = order). */
const ORDER_JOURNALS = `
  SELECT j.id FROM fin.journal_entry j WHERE j.legal_entity_id = $1 AND (
    (j.source_type = 'om.online_order' AND j.source_id = ANY($2::uuid[]))
    OR (j.source_type = 'om.cancellation' AND j.source_id IN (SELECT id FROM om.cancellation WHERE order_id = ANY($2::uuid[])))
    OR (j.source_type = 'tax.tax_document' AND j.source_id IN (
          SELECT id FROM tax.tax_document WHERE source_group_id = ANY($2::uuid[]))))`;

/** Balance (Dr − Cr) of an account role over the orders' journals. */
async function balance(role: string, orderIds: string[]) {
  const r = await h.db.one<{ v: string }>(
    `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS v FROM fin.journal_line l JOIN fin.account a ON a.id = l.account_id
     WHERE l.journal_id IN (${ORDER_JOURNALS}) AND a.system_role = $3`,
    [le, orderIds, role],
  );
  return Number(r!.v);
}

/** Every journal of the orders balances; returns how many there are. */
async function assertBalanced(orderIds: string[]) {
  const rows = await h.db.query<{ id: string; dr: string; cr: string }>(
    `SELECT l.journal_id AS id, sum(l.debit)::text AS dr, sum(l.credit)::text AS cr FROM fin.journal_line l
     WHERE l.journal_id IN (${ORDER_JOURNALS}) GROUP BY l.journal_id`,
    [le, orderIds],
  );
  for (const r of rows) expect(Number(r.dr), `journal ${r.id}`).toBe(Number(r.cr));
  return rows.length;
}

/** Store credit the RTN ledger issued for the orders (their returns and cancellations, RTO included). */
async function rtnIssued(orderIds: string[]) {
  const r = await h.db.one<{ v: string }>(
    `SELECT coalesce(sum(e.amount), 0)::text AS v FROM rtn.store_credit_entry e
     WHERE e.entry_type = 'issue' AND (
       (e.source_type = 'rtn.return' AND e.source_id IN (
          SELECT id FROM rtn.return_request WHERE original_type = 'online_order' AND original_id = ANY($1::uuid[])))
       OR (e.source_type = 'om.cancellation' AND e.source_id IN (SELECT id FROM om.cancellation WHERE order_id = ANY($1::uuid[]))))`,
    [orderIds],
  );
  return Number(r!.v);
}

/** Residuals once a flow completes: advance and exchange clearing 0; FIN store-credit liability = RTN ledger. */
async function assertSettled(orderIds: string[], storeCredit: number) {
  expect(await balance('customer_advance', orderIds)).toBe(0);
  expect(await balance('exchange_clearing', orderIds)).toBe(0);
  expect(await rtnIssued(orderIds)).toBe(storeCredit);
  expect(0 - (await balance('store_credit_liability', orderIds))).toBe(storeCredit);
  expect(
    await h.db.query(`SELECT 1 FROM fin.unposted_event WHERE status = 'pending' AND legal_entity_id = $1`, [
      le,
    ]),
  ).toEqual([]);
}

async function journalOf(docId: string) {
  const j = await h.db.one<{ id: string; event_type: string }>(
    `SELECT id, event_type FROM fin.journal_entry WHERE source_type = 'tax.tax_document' AND source_id = $1 AND kind = 'auto'`,
    [docId],
  );
  const lines = await h.db.query<Line>(
    `SELECT line_role, debit::text, credit::text FROM fin.journal_line WHERE journal_id = $1 ORDER BY line_no`,
    [j!.id],
  );
  const role = (r: string) => {
    const l = lines.find((x) => x.line_role === r);
    return l ? Number(l.debit) - Number(l.credit) : 0;
  };
  return { ...j!, lines, role };
}

/** Return flow at the warehouse: receive the units, inspect them all resaleable, complete. */
async function receiveInspectComplete(
  returnId: string,
  receiptId: string,
  units: { skuId: string; qty: number }[],
) {
  await receiveReturn(
    h,
    w,
    receiptId,
    units.map((u) => ({ barcode: barcode(u.skuId), qty: u.qty })),
  );
  const r = await getReturn(h, w, returnId);
  await h
    .http()
    .post(`${R}/returns/${r.id}/inspect`)
    .set(w.op.auth)
    .send({ lines: r.lines.map((l) => ({ lineId: l.id, outcome: 'resaleable' })) })
    .expect(200);
  const done = await h.http().post(`${R}/returns/${r.id}/complete`).set(w.op.auth);
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  await settle();
  return done.body as { creditAmount: string; exchange: { replacementId: string; status: string } | null };
}

async function requestReturn(
  auth: Record<string, string>,
  orderNo: string,
  lines: Record<string, unknown>[],
) {
  const res = await h
    .http()
    .post(`${C}/me/orders/${orderNo}/returns`)
    .set(auth)
    .set(idem())
    .send({ unwornWithTags: true, lines });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; receiptId: string; exchange: { replacementId: string } | null };
}

/** Pick, pack and dispatch the open fulfilment of an order. */
async function ship(orderId: string, lines: { skuId: string; qty: number }[]) {
  const o = await order(h, w, orderId);
  const f = o.fulfilments.find((x) => x.status !== 'cancelled')!;
  await pick(h, w, f.pickListId!, barcodes());
  await settle();
  const pkg = await pack(h, w, f.pickListId!, f.id, lines);
  const awb = await bookAndDispatch(h, w, f.id, pkg);
  await settle();
  return { fulfilmentId: f.id, awb };
}

beforeAll(async () => {
  await h.start();
  w = await omsWorld(h);
  le = w.org.legalEntities.in;
  const fc = await h.user([{ role: 'FINANCE_CONTROLLER' }]);
  await seedChart(h, fc, le);
  const gstin = (await h.db.one<{ id: string }>(
    `SELECT tax_registration_id AS id FROM org.location WHERE id = $1`,
    [w.org.locations.wh],
  ))!.id;
  await h.series('ECOM_INVOICE', le, `E${uniq().slice(-3)}`, { gapFree: true, taxRegistrationId: gstin });
  cnPrefix = `N${uniq().slice(-3)}`;
  await h.series('ECOM_CREDIT_NOTE', le, cnPrefix, { gapFree: true, taxRegistrationId: gstin });
  s = await sellableStyle(h, w, '1050');
  // S and M in stock; L has none (the unavailable exchange).
  for (const k of s.skus.slice(0, 2)) await stockAt(h, k.id, w.org.locations.wh, 20);
}, 180_000);
afterAll(() => h.stop());

describe('online return to store credit: GST credit note and refund posting', () => {
  it('issues a credit note against the fulfilment invoice and posts Dr sales returns + GST / Cr store credit', async () => {
    const auth = await signIn(h, phone());
    const a = s.skus[0]!.id;
    const d = await deliveredOrder(h, w, s, auth, [{ skuId: a, qty: 2 }]);
    await settle();
    const inv = await invoiceOf(d.fulfilmentId);
    const ret = await requestReturn(auth, d.orderNo, [
      { orderLineId: d.lines[0]!.id, qty: 1, reasonCode: 'SIZE' },
    ]);
    const done = await receiveInspectComplete(ret.id, ret.receiptId, [{ skuId: a, qty: 1 }]);
    expect(Number(done.creditAmount)).toBe(1050);

    // The credit note: ECOM_CREDIT_NOTE series of the invoicing GSTIN, linked to the invoice and the order.
    const notes = await docs(`original_tax_document_id = $1`, [inv.id]);
    expect(notes).toHaveLength(1);
    const cn = notes[0]!;
    expect(cn).toMatchObject({
      doc_kind: 'credit_note',
      channel: 'online',
      source_group_id: d.orderId,
      status: 'issued',
    });
    expect(cn.doc_no.startsWith(cnPrefix)).toBe(true);
    expect(Number(cn.total)).toBe(1050);
    expect(Number(cn.taxable_value)).toBe(1000); // 5% GST included in 1050

    const j = await journalOf(cn.id);
    expect(j.event_type).toBe('rtn.return.completed');
    expect(j.role('sales_returns')).toBe(1000);
    expect(j.role('output_cgst') + j.role('output_sgst') + j.role('output_igst')).toBe(50);
    expect(j.role('store_credit_liability')).toBe(-1050);
    // The COGS reversal still posts on its own journal.
    expect(
      await h.db.one(`SELECT 1 FROM fin.journal_entry WHERE source_type = 'rtn.return' AND source_id = $1`, [
        ret.id,
      ]),
    ).toBeTruthy();

    expect(await assertBalanced([d.orderId])).toBeGreaterThanOrEqual(3); // advance, invoice, credit note
    await assertSettled([d.orderId], 1050);

    // A redelivered event changes nothing: one credit note, one journal.
    const ev = (await events(h, 'rtn.return.completed', ret.id))[0]!;
    await h.db.query(
      `UPDATE intg.event_delivery SET status = 'pending', next_attempt_at = now()
       WHERE event_id = (SELECT id FROM intg.outbox_event WHERE event_type = 'rtn.return.completed' AND aggregate_id = $1)
         AND subscriber LIKE 'fin.%'`,
      [ret.id],
    );
    await settle();
    expect(ev).toBeTruthy();
    expect(await docs(`original_tax_document_id = $1`, [inv.id])).toHaveLength(1);
    const n = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM fin.journal_entry WHERE source_type = 'tax.tax_document' AND source_id = $1`,
      [cn.id],
    );
    expect(n!.n).toBe(1);
  });
});

describe('RTO: the refund reaches RTN and FIN', () => {
  it('issues the store credit, a credit note against the invoice, and posts the refund; the advance nets to zero', async () => {
    const a = s.skus[1]!.id;
    const placed = await guestOrder(h, [{ skuId: a, qty: 1 }]);
    await pay(h, placed.gatewayOrderRef);
    await settle();
    const { fulfilmentId, awb } = await ship(placed.orderId, [{ skuId: a, qty: 1 }]);
    const inv = await invoiceOf(fulfilmentId);
    for (const reason of ['customer not available', 'address not found', 'refused'])
      await courierEvent(h, awb, 'delivery_failed', reason);
    await settle();
    const f = await fulfilment(h, w, fulfilmentId);
    expect(f.status).toBe('rto_initiated');
    await h
      .http()
      .post(`/api/v1/store/wms/receipts/${f.rtoReceiptId}/scan`)
      .set(w.op.auth)
      .set(idem())
      .send({ barcode: barcode(a), qty: '1' })
      .expect(200);
    await h
      .http()
      .post(`/api/v1/admin/wms/receipts/${f.rtoReceiptId}/complete`)
      .set(w.sup.auth)
      .send({})
      .expect(200);
    await settle();

    const o = await order(h, w, placed.orderId);
    const c = o.cancellations.find((x) => x.initiatedBy === 'system_rto')!;
    expect(c).toMatchObject({ refundMethod: 'store_credit', reasonCode: 'RTO' });
    const refund = Number(c.refundAmount);
    expect(refund).toBe(1050);
    // The RTO event carries the refund; no om.order_line.cancelled for returned lines.
    const ev = (await events(h, 'om.fulfilment.rto_received', fulfilmentId))[0]!;
    expect(ev.payload).toMatchObject({ refund: { method: 'store_credit', amount: '1050.00' } });
    expect(await events(h, 'om.order_line.cancelled', o.lines[0]!.id)).toEqual([]);

    // Credit note against the fulfilment invoice.
    const cn = (
      await docs(`source_type = 'om.fulfilment' AND source_id = $1 AND doc_kind = 'credit_note'`, [
        fulfilmentId,
      ])
    )[0]!;
    expect(cn).toMatchObject({
      original_tax_document_id: inv.id,
      source_group_id: placed.orderId,
      channel: 'online',
    });
    expect(cn.doc_no.startsWith(cnPrefix)).toBe(true);
    expect(Number(cn.total)).toBe(refund);
    const j = await journalOf(cn.id);
    expect(j.event_type).toBe('om.fulfilment.rto_received');
    expect(j.role('sales_returns')).toBe(1000);
    expect(j.role('store_credit_liability')).toBe(-refund);
    expect(j.role('customer_advance')).toBe(0);

    await assertBalanced([placed.orderId]);
    await assertSettled([placed.orderId], refund);

    // Idempotent: the RTO event again issues no second store credit.
    await h.app.get(ReturnService).onOrderCancelled(ev.payload);
    expect(await rtnIssued([placed.orderId])).toBe(refund);
  });
});

describe('online exchange: the returned value pays the replacement', () => {
  it('credit note to exchange clearing, replacement advance from it, replacement invoice consumes it', async () => {
    const auth = await signIn(h, phone());
    const [small, medium] = [s.skus[0]!.id, s.skus[1]!.id];
    const d = await deliveredOrder(h, w, s, auth, [{ skuId: small, qty: 1 }]);
    await settle();
    const inv = await invoiceOf(d.fulfilmentId);
    const ret = await requestReturn(auth, d.orderNo, [
      { orderLineId: d.lines[0]!.id, qty: 1, reasonCode: 'SIZE', exchangeSkuId: medium },
    ]);
    const replacementId = ret.exchange!.replacementId;
    const done = await receiveInspectComplete(ret.id, ret.receiptId, [{ skuId: small, qty: 1 }]);
    expect(Number(done.creditAmount)).toBe(0);
    expect(done.exchange!.status).toBe('released');

    // The returned units' credit note feeds exchange clearing, not store credit.
    const cn = (await docs(`original_tax_document_id = $1`, [inv.id]))[0]!;
    expect(Number(cn.total)).toBe(1050);
    const j = await journalOf(cn.id);
    expect(j.role('exchange_clearing')).toBe(-1050);
    expect(j.role('store_credit_liability')).toBe(0);
    // The replacement's payment: Dr exchange clearing / Cr customer advance.
    const paid = await h.db.query<Line>(
      `SELECT l.line_role, l.debit::text, l.credit::text FROM fin.journal_line l JOIN fin.journal_entry j ON j.id = l.journal_id
       WHERE j.source_type = 'om.online_order' AND j.source_id = $1 AND j.event_type = 'om.order.paid'`,
      [replacementId],
    );
    expect(paid.map((l) => [l.line_role, Number(l.debit), Number(l.credit)]).sort()).toEqual([
      ['customer_advance', 0, 1050],
      ['exchange_clearing', 1050, 0],
    ]);
    expect(await balance('customer_advance', [d.orderId, replacementId])).toBe(-1050);

    // The replacement ships: its invoice consumes the advance.
    const shipped = await ship(replacementId, [{ skuId: medium, qty: 1 }]);
    expect(Number((await invoiceOf(shipped.fulfilmentId)).total)).toBe(1050);
    await assertBalanced([d.orderId, replacementId]);
    await assertSettled([d.orderId, replacementId], 0);
  });

  it('a replacement that cannot be reserved is refunded to store credit, and the advance still nets to zero', async () => {
    const auth = await signIn(h, phone());
    const [small, large] = [s.skus[0]!.id, s.skus[2]!.id];
    const d = await deliveredOrder(h, w, s, auth, [{ skuId: small, qty: 1 }]);
    await settle();
    const ret = await requestReturn(auth, d.orderNo, [
      { orderLineId: d.lines[0]!.id, qty: 1, reasonCode: 'SIZE', exchangeSkuId: large },
    ]);
    const replacementId = ret.exchange!.replacementId;
    const done = await receiveInspectComplete(ret.id, ret.receiptId, [{ skuId: small, qty: 1 }]);
    expect(done.exchange!.status).toBe('released');
    const o = await order(h, w, replacementId);
    expect(o.lines[0]!.status).toBe('cancelled');
    expect(o.cancellations[0]).toMatchObject({
      refundMethod: 'store_credit',
      refundAmount: expect.any(String),
    });
    expect(Number(o.cancellations[0]!.refundAmount)).toBe(1050);

    await assertBalanced([d.orderId, replacementId]);
    await assertSettled([d.orderId, replacementId], 1050);
  });
});
