import { uuidv7 } from '@enzi/domain-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GST_PROVIDER, type SandboxGstProvider } from '../src/modules/fin/index.js';
import { MESSAGE_PROVIDER, MessagingService } from '../src/platform/msg/messaging.service.js';
import {
  type RoutingMessageProvider,
  StubChannelProvider,
  WebhookSigner,
} from '../src/platform/msg/providers.js';
import { phone } from './support/crm.js';
import { seedChart } from './support/fin.js';
import { Harness, uniq } from './support/harness.js';
import { seedStock } from './support/inv.js';
import {
  bookAndDispatch,
  guestOrder,
  omsWorld,
  type OmsWorld,
  order,
  pack,
  pay,
  pick,
  sellableStyle as onlineStyle,
  stockAt,
} from './support/oms.js';
import { cart, now, openSession, post, posWorld, type PosWorld, sellableStyle } from './support/pos.js';

const h = new Harness();
let w: PosWorld;
let ow: OmsWorld;
let skus: { id: string; skuCode: string; barcode: string }[];
let sessionId: string;

const api = (p: string) => `/api/v1/admin${p}`;
type Line = { line_role: string; debit: string; credit: string; account_code: string };

async function journal(sourceType: string, sourceId: string) {
  const j = await h.db.one<{ id: string; journal_no: string; status: string; journal_date: string }>(
    `SELECT id, journal_no, status, journal_date FROM fin.journal_entry WHERE source_type = $1 AND source_id = $2 AND kind = 'auto'`,
    [sourceType, sourceId],
  );
  if (!j) return null;
  const lines = await h.db.query<Line>(
    `SELECT l.line_role, l.debit, l.credit, a.code AS account_code FROM fin.journal_line l
     JOIN fin.account a ON a.id = l.account_id WHERE l.journal_id = $1 ORDER BY l.line_no`,
    [j.id],
  );
  return { ...j, lines };
}

const total = (lines: Line[], side: 'debit' | 'credit') =>
  lines.reduce((s, l) => s + Number(l[side]), 0).toFixed(4);
const role = (lines: Line[], r: string) => {
  const l = lines.find((x) => x.line_role === r);
  return l ? { debit: Number(l.debit), credit: Number(l.credit) } : null;
};

async function taxDocs(sourceType: string, sourceId: string) {
  const r = await h
    .http()
    .get(api(`/tax-documents?sourceType=${sourceType}&sourceId=${sourceId}`))
    .set(w.fc.auth)
    .expect(200);
  return r.body as {
    id: string;
    docKind: string;
    docNo: string;
    taxableValue: string;
    cgst: string;
    sgst: string;
    igst: string;
    total: string;
    status: string;
    retainUntil: string;
  }[];
}

async function trialBalance(legalEntityId: string) {
  const r = await h
    .http()
    .get(api(`/reports/trial-balance?legalEntityId=${legalEntityId}&asOf=2027-12-31`))
    .set(w.fc.auth)
    .expect(200);
  return r.body as { balanced: boolean; totalDebit: string; totalCredit: string };
}

beforeAll(async () => {
  await h.start();
  w = await posWorld(h);
  await seedChart(h, w.fc, w.org.legalEntities.in);
  ({ skus } = await sellableStyle(h, w));
  sessionId = await openSession(h, w);
});
afterAll(() => h.stop());

describe('FIN M4 POS tax documents and journals (§6.7)', () => {
  let saleId: string;
  let invoiceNo: string;

  it('AC-26 a POS sale produces a GST tax document and a balanced revenue / GST / tender journal', async () => {
    saleId = await cart(h, w, sessionId);
    await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: skus[0]!.id, qty: 2 }).expect(200);
    await post(h, w.staff, `/sales/${saleId}/payments`, { tenderType: 'cash', tendered: '2100' }).expect(200);
    const done = await post(h, w.staff, `/sales/${saleId}/complete`, { clientTimestamp: now() }, w.device);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    invoiceNo = done.body.invoiceNo;
    await h.drainEvents();

    const [doc] = await taxDocs('pos.sale', saleId);
    // Back-link from fin.tax_document.issued (POS listens; FIN does not depend on POS).
    const linked = await h.db.one<{ tax_document_id: string }>(
      `SELECT tax_document_id FROM pos.sale WHERE id = $1`,
      [saleId],
    );
    expect(linked!.tax_document_id).toBe(doc!.id);
    expect(doc).toMatchObject({
      docKind: 'tax_invoice',
      docNo: invoiceNo,
      taxableValue: '2000.0000',
      cgst: '50.0000',
      sgst: '50.0000',
      igst: '0.0000',
      total: '2100.0000',
      status: 'issued',
    });
    const full = await h
      .http()
      .get(api(`/tax-documents/${doc!.id}`))
      .set(w.fc.auth)
      .expect(200);
    expect(full.body.lines).toHaveLength(1);
    expect(full.body.lines[0]).toMatchObject({
      hsnCode: expect.any(String),
      ratePct: '5.0000',
      qty: '2.0000',
    });
    expect(full.body.gstin).toBe(w.org.gstin);

    const j = await journal('tax.tax_document', doc!.id);
    expect(j?.status).toBe('posted');
    expect(total(j!.lines, 'debit')).toBe(total(j!.lines, 'credit'));
    expect(role(j!.lines, 'tender_cash')).toEqual({ debit: 2100, credit: 0 });
    expect(role(j!.lines, 'revenue')).toEqual({ debit: 0, credit: 2000 });
    expect(role(j!.lines, 'output_cgst')).toEqual({ debit: 0, credit: 50 });
    expect(role(j!.lines, 'output_sgst')).toEqual({ debit: 0, credit: 50 });

    // A redelivered event changes nothing.
    await h.db.query(
      `UPDATE intg.event_delivery SET status = 'pending', next_attempt_at = now() WHERE subscriber = 'fin.posting'
         AND event_id = (SELECT id FROM intg.outbox_event WHERE event_type = 'pos.sale.completed' AND aggregate_id = $1)`,
      [saleId],
    );
    await h.drainEvents();
    expect(await taxDocs('pos.sale', saleId)).toHaveLength(1);
    expect(
      (
        await h.db.query(
          `SELECT 1 FROM fin.journal_entry WHERE source_type = 'tax.tax_document' AND source_id = $1`,
          [doc!.id],
        )
      ).length,
    ).toBe(1);
  });

  it('AC-47 tax documents are retained 8 years from the end of the fiscal year and cannot be deleted', async () => {
    const [doc] = await taxDocs('pos.sale', saleId);
    const fyEnd = await h.db.one<{ d: string }>(
      `SELECT to_char(max(end_date), 'YYYY-MM-DD') AS d FROM org.fiscal_period WHERE legal_entity_id = $1
         AND fiscal_year = (SELECT fiscal_year FROM org.fiscal_period WHERE legal_entity_id = $1 AND current_date BETWEEN start_date AND end_date)`,
      [w.org.legalEntities.in],
    );
    expect(doc!.retainUntil).toBe(`${Number(fyEnd!.d.slice(0, 4)) + 8}${fyEnd!.d.slice(4)}`);
    await expect(h.db.query(`DELETE FROM tax.tax_document WHERE id = $1`, [doc!.id])).rejects.toThrow(
      /cannot be deleted/,
    );
    await expect(
      h.db.query(`UPDATE tax.tax_document SET total = 1 WHERE id = $1`, [doc!.id]),
    ).rejects.toThrow(/immutable/);
  });

  it('a POS return registers a credit note against the invoice and reverses revenue and GST to store credit', async () => {
    const ret = await post(h, w.staff, '/returns', { sessionId, originalSaleId: saleId, phone: phone() });
    expect(ret.status, JSON.stringify(ret.body)).toBe(201);
    const orig = await h.http().get(`/api/v1/store/pos/sales/${saleId}`).set(w.staff.auth).expect(200);
    const r1 = await post(h, w.staff, `/returns/${ret.body.id}/lines`, {
      originalSaleLineId: orig.body.lines[0].id,
      qty: 1,
      reasonCode: 'SIZE',
    }).expect(200);
    await post(h, w.staff, `/returns/${ret.body.id}/inspect`, {
      lines: [{ lineId: r1.body.lines[0].id, outcome: 'resaleable' }],
    }).expect(200);
    const done = await post(
      h,
      w.staff,
      `/returns/${ret.body.id}/complete`,
      { clientTimestamp: now() },
      w.device,
    );
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    await h.drainEvents();

    const [cn] = await taxDocs('pos.sale', ret.body.id);
    const [inv] = await taxDocs('pos.sale', saleId);
    const links = await h.db.query<{ id: string; tax_document_id: string }>(
      `SELECT id, tax_document_id FROM pos.sale WHERE id = ANY($1::uuid[])`,
      [[ret.body.id, saleId]],
    );
    expect(Object.fromEntries(links.map((l) => [l.id, l.tax_document_id]))).toEqual({
      [ret.body.id]: cn!.id,
      [saleId]: inv!.id,
    });
    expect(cn).toMatchObject({
      docKind: 'credit_note',
      docNo: done.body.creditNoteNo,
      taxableValue: '1000.0000',
      cgst: '25.0000',
      sgst: '25.0000',
      total: '1050.0000',
    });
    const full = await h
      .http()
      .get(api(`/tax-documents/${cn!.id}`))
      .set(w.fc.auth)
      .expect(200);
    expect(full.body.originalTaxDocumentId).toBe(inv!.id);
    const j = await journal('tax.tax_document', cn!.id);
    expect(total(j!.lines, 'debit')).toBe(total(j!.lines, 'credit'));
    expect(role(j!.lines, 'sales_returns')).toEqual({ debit: 1000, credit: 0 });
    expect(role(j!.lines, 'output_cgst')).toEqual({ debit: 25, credit: 0 });
    expect(role(j!.lines, 'store_credit_liability')).toEqual({ debit: 0, credit: 1050 });
  });

  it('§6.13 HO reconciliation posts the session cash difference to cash over / short', async () => {
    await post(h, w.staff, `/sessions/${sessionId}/start-close`, {}).expect(200);
    const counted = await post(h, w.staff, `/sessions/${sessionId}/counts`, {
      counts: [
        { tenderType: 'cash', countedAmount: '4050' },
        { tenderType: 'card', countedAmount: '0' },
        { tenderType: 'upi', countedAmount: '0' },
      ],
    }).expect(200);
    const cash = counted.body.counts.find((c: { tenderType: string }) => c.tenderType === 'cash');
    expect(cash.difference).toBe('-50.0000');
    await post(h, w.staff, `/sessions/${sessionId}/close`, {
      reasons: [{ tenderType: 'cash', reasonCode: 'SHORT', note: 'Change error' }],
    }).expect(200);
    await h.drainEvents();
    expect(await journal('pos.session', sessionId)).toBeNull(); // posts only after HO reconciles
    await h
      .http()
      .post(`/api/v1/admin/pos/sessions/${sessionId}/reconcile`)
      .set(w.fc.auth)
      .send({ note: 'Deposit checked', bankDepositRef: 'DEP-9' })
      .expect(200);
    await h.drainEvents();
    const j = await journal('pos.session', sessionId);
    expect(role(j!.lines, 'cash_over_short')).toEqual({ debit: 50, credit: 0 });
    expect(role(j!.lines, 'tender_cash')).toEqual({ debit: 0, credit: 50 });
  });
});

describe('FIN M4 online invoice and settlements (§6.8)', () => {
  let paymentRef: string;
  let paidAmount: string;
  let le: string;

  it('an OMS shipment raises an ECOM GST invoice per GSTIN and posts it against the customer advance', async () => {
    ow = await omsWorld(h);
    le = ow.org.legalEntities.in;
    await seedChart(h, w.fc, le);
    const gst = await h.db.one<{ tax_registration_id: string }>(
      `SELECT tax_registration_id FROM org.location WHERE id = $1`,
      [ow.org.locations.wh],
    );
    await h.series('ECOM_INVOICE', le, `E${uniq().slice(-3)}`, {
      gapFree: true,
      taxRegistrationId: gst!.tax_registration_id,
    });
    const s = await onlineStyle(h, ow, '1050');
    const sku = s.skus[0]!.id;
    await stockAt(h, sku, ow.org.locations.wh, 5);
    const placed = await guestOrder(h, [{ skuId: sku, qty: 2 }]);
    await pay(h, placed.gatewayOrderRef);
    await h.drainEvents();
    const intent = await h.db.one<{ gateway_payment_ref: string; amount: string }>(
      `SELECT gateway_payment_ref, amount FROM om.payment_intent WHERE order_id = $1`,
      [placed.orderId],
    );
    paymentRef = intent!.gateway_payment_ref;
    paidAmount = intent!.amount;
    const adv = await journal('om.online_order', placed.orderId);
    expect(role(adv!.lines, 'gateway_clearing')).toEqual({ debit: Number(paidAmount), credit: 0 });
    expect(role(adv!.lines, 'customer_advance')).toEqual({ debit: 0, credit: Number(paidAmount) });

    const o = await order(h, ow, placed.orderId);
    const f = o.fulfilments[0]!;
    await pick(h, ow, f.pickListId!, new Map(s.skus.map((k) => [k.id, k.primaryBarcode])));
    const pkg = await pack(h, ow, f.pickListId!, f.id, [{ skuId: sku, qty: 2 }]);
    await bookAndDispatch(h, ow, f.id, pkg);
    await h.drainEvents();

    const [doc] = await taxDocs('om.fulfilment', f.id);
    expect(doc).toBeTruthy();
    const linked = await h.db.one<{ tax_document_id: string }>(
      `SELECT tax_document_id FROM om.fulfilment WHERE id = $1`,
      [f.id],
    );
    expect(linked!.tax_document_id).toBe(doc!.id);
    expect(doc!.docKind).toBe('tax_invoice');
    expect(doc!.docNo).toMatch(/^E/);
    expect(Number(doc!.total)).toBe(Number(paidAmount)); // one fulfilment invoices the whole order
    expect(Number(doc!.cgst)).toBeGreaterThan(0); // ship-to state 27 = the warehouse GSTIN state
    expect(doc!.igst).toBe('0.0000');
    const full = await h
      .http()
      .get(api(`/tax-documents/${doc!.id}`))
      .set(w.fc.auth)
      .expect(200);
    expect(full.body).toMatchObject({ supplyType: 'b2c', channel: 'online', placeOfSupplyState: '27' });
    expect(full.body.lines.find((l: { skuId: string }) => l.skuId === sku)).toMatchObject({
      taxableValue: '2000.0000',
      cgst: '50.0000',
      sgst: '50.0000',
    });
    const j = await journal('tax.tax_document', doc!.id);
    expect(total(j!.lines, 'debit')).toBe(total(j!.lines, 'credit'));
    expect(role(j!.lines, 'customer_advance')).toEqual({ debit: Number(doc!.total), credit: 0 });
    expect(role(j!.lines, 'revenue')!.credit).toBe(2000);
  });

  it('settlement reports import, match to receipts, refuse to post with unmatched lines, then post fees', async () => {
    const fee = (Number(paidAmount) * 0.02).toFixed(2);
    const tax = (Number(fee) * 0.18).toFixed(2);
    const batchRef = uniq('STL-');
    const imp = await h
      .http()
      .post(api('/settlements/import'))
      .set(w.fc.auth)
      .send({
        legalEntityId: le,
        provider: 'sandbox-pg',
        providerKind: 'gateway',
        batchRef,
        settlementDate: new Date().toISOString().slice(0, 10),
        csv: `payment_ref,amount,fee,tax_on_fee\r\n${paymentRef},${paidAmount},${fee},${tax}\r\nUNKNOWN-${uniq()},100.00,2.00,0.36\r\n`,
      });
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    expect(imp.body.status).toBe('imported');
    expect(imp.body.lines.map((l: { matchStatus: string }) => l.matchStatus)).toEqual([
      'matched',
      'unmatched',
    ]);
    const refused = await h
      .http()
      .post(api(`/settlements/${imp.body.id}/post`))
      .set(w.fc.auth);
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('FIN_SETTLEMENT_UNMATCHED');
    const dup = await h.http().post(api('/settlements/import')).set(w.fc.auth).send({
      legalEntityId: le,
      provider: 'sandbox-pg',
      providerKind: 'gateway',
      batchRef,
      settlementDate: '2026-12-01',
      csv: 'payment_ref,amount,fee\r\nX,1,0\r\n',
    });
    expect(dup.body.code).toBe('FIN_SETTLEMENT_DUPLICATE');

    // The provider's corrected batch: only the real receipt.
    const ok = await h
      .http()
      .post(api('/settlements/import'))
      .set(w.fc.auth)
      .send({
        legalEntityId: le,
        provider: 'sandbox-pg',
        providerKind: 'gateway',
        batchRef: uniq('STL-'),
        settlementDate: new Date().toISOString().slice(0, 10),
        csv: `payment_ref,amount,fee,tax_on_fee\n${paymentRef},${paidAmount},${fee},${tax}\n`,
      })
      .expect(201);
    expect(ok.body.status).toBe('matched');
    expect(ok.body.lines[0]).toMatchObject({ matchedSourceType: 'om.payment_intent' });
    const posted = await h
      .http()
      .post(api(`/settlements/${ok.body.id}/post`))
      .set(w.fc.auth);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.status).toBe('posted');
    const j = await journal('fin.settlement_batch', ok.body.id);
    const net = Number(paidAmount) - Number(fee) - Number(tax);
    expect(role(j!.lines, 'bank')!.debit).toBeCloseTo(net, 4);
    expect(role(j!.lines, 'settlement_fees')!.debit).toBeCloseTo(Number(fee), 4);
    expect(role(j!.lines, 'input_tax')!.debit).toBeCloseTo(Number(tax), 4);
    expect(role(j!.lines, 'gateway_clearing')!.credit).toBeCloseTo(Number(paidAmount), 4);
    // The same receipt in a later batch is a duplicate.
    const again = await h
      .http()
      .post(api('/settlements/import'))
      .set(w.fc.auth)
      .send({
        legalEntityId: le,
        provider: 'sandbox-pg',
        providerKind: 'gateway',
        batchRef: uniq('STL-'),
        settlementDate: new Date().toISOString().slice(0, 10),
        csv: `payment_ref,amount,fee\n${paymentRef},${paidAmount},0\n`,
      })
      .expect(201);
    expect(again.body.lines[0].matchStatus).toBe('duplicate');
  });

  it('AC-26 the trial balance of each entity still balances, and the journal export is idempotent by journal no', async () => {
    for (const e of [w.org.legalEntities.in, le]) {
      const tb = await trialBalance(e);
      expect(tb.balanced).toBe(true);
      expect(tb.totalDebit).toBe(tb.totalCredit);
    }
    const today = new Date().toISOString().slice(0, 10);
    const first = await h
      .http()
      .post(api('/accounting-exports'))
      .set(w.fc.auth)
      .send({ legalEntityId: le, from: '2026-01-01', to: today });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.journalCount).toBeGreaterThan(0);
    expect(first.body.newJournalCount).toBe(first.body.journalCount);
    const second = await h
      .http()
      .post(api('/accounting-exports'))
      .set(w.fc.auth)
      .send({ legalEntityId: le, from: '2026-01-01', to: today })
      .expect(201);
    expect(second.body.journalCount).toBe(first.body.journalCount);
    expect(second.body.newJournalCount).toBe(0);
    const onlyNew = await h
      .http()
      .post(api('/accounting-exports'))
      .set(w.fc.auth)
      .send({ legalEntityId: le, from: '2026-01-01', to: today, onlyNew: true })
      .expect(201);
    expect(onlyNew.body.journalCount).toBe(0);
    const file = await h.db.one<{ retention_class: string }>(
      `SELECT retention_class FROM doc.file_object WHERE id = $1`,
      [first.body.fileId],
    );
    expect(file!.retention_class).toBe('invoice_8y');
  });
});

describe('FIN M4 GST provider: e-way bill and IRN (I7)', () => {
  it('blocks dispatch of an inter-GSTIN transfer without an e-way bill; the queue retries the provider', async () => {
    const le = w.org.legalEntities.in;
    const pan = `AB${String.fromCharCode(65 + Math.floor(Math.random() * 26))}DE${String(Math.floor(Math.random() * 9000) + 1000)}F`;
    const kaGst = uuidv7();
    await h.db.query(
      `INSERT INTO org.tax_registration (id, legal_entity_id, tax_type, registration_no, state_code) VALUES ($1,$2,'IN_GST',$3,'29')`,
      [kaGst, le, `29${pan}1ZK`],
    );
    const blr = uuidv7();
    await h.db.query(
      `INSERT INTO org.location (id, code, name, type, legal_entity_id, tax_registration_id, city, state_code, country_code, is_sellable)
       VALUES ($1,$2,'Bengaluru store','store',$3,$4,'Bengaluru','29','IN',true)`,
      [blr, `ST-BLR-${uniq()}`, le, kaGst],
    );
    const whGst = await h.db.one<{ tax_registration_id: string }>(
      `SELECT tax_registration_id FROM org.location WHERE id = $1`,
      [w.org.locations.wh],
    );
    await h.series('TRANSFER_INVOICE', le, `T${uniq().slice(-3)}`, {
      gapFree: true,
      taxRegistrationId: whGst!.tax_registration_id,
    });
    await h.db.query(
      `INSERT INTO fin.setting (id, legal_entity_id, key, value) VALUES ($1, $2, 'gst.eway_threshold', '1000')`,
      [uuidv7(), le],
    );
    const sup = await h.user([
      { role: 'WAREHOUSE_SUPERVISOR', scopeType: 'location', scopeId: w.org.locations.wh },
    ]);
    await seedStock(h, skus[1]!.id, w.org.locations.wh, 10);
    const tr = await h
      .http()
      .post('/api/v1/admin/inv/transfers')
      .set(w.merch.auth)
      .send({
        fromLocationId: w.org.locations.wh,
        toLocationId: blr,
        transferType: 'replenishment',
        lines: [{ skuId: skus[1]!.id, qty: 5 }],
      })
      .expect(201);
    const id = tr.body.id as string;
    await h.http().post(`/api/v1/admin/inv/transfers/${id}/approve`).set(w.merch.auth).expect(200);
    await h.http().post(`/api/v1/admin/inv/transfers/${id}/pick`).set(sup.auth).expect(200);
    const dispatch = () => h.http().post(`/api/v1/admin/inv/transfers/${id}/dispatch`).set(sup.auth).send({});

    const blocked = await dispatch();
    expect(blocked.status).toBe(422);
    expect(blocked.body.code).toBe('FIN_EWAY_BILL_REQUIRED');

    // The GST provider is down: the request is queued, and dispatch stays blocked.
    const gsp = h.app.get<SandboxGstProvider>(GST_PROVIDER);
    gsp.failNext(1);
    const ewb = await h
      .http()
      .post(api('/eway-bills'))
      .set(sup.auth)
      .send({ transferId: id, consignmentValue: '2000', vehicleNo: 'MH04AB1234', distanceKm: 980 });
    expect(ewb.status, JSON.stringify(ewb.body)).toBe(201);
    expect(ewb.body).toMatchObject({ status: 'pending', attempts: 1, ewbNo: null });
    expect((await dispatch()).body.code).toBe('FIN_EWAY_BILL_REQUIRED');

    await h.db.query(`UPDATE tax.eway_bill SET next_attempt_at = now() WHERE id = $1`, [ewb.body.id]);
    await h.runJob('fin.gst_provider_queue');
    const list = await h
      .http()
      .get(api(`/eway-bills?sourceId=${id}`))
      .set(w.fc.auth)
      .expect(200);
    expect(list.body[0]).toMatchObject({ status: 'generated', ewbNo: expect.stringMatching(/^\d{12}$/) });

    const ok = await dispatch();
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    await h.drainEvents();

    // The stock-transfer invoice (IGST: Maharashtra → Karnataka) is linked to the e-way bill and queued for an IRN.
    const [doc] = await taxDocs('inv.transfer_order', id);
    expect(doc).toMatchObject({
      docKind: 'tax_invoice',
      taxableValue: '2000.0000',
      cgst: '0.0000',
      igst: '100.0000',
    });
    const ewbRow = await h.db.one<{ tax_document_id: string }>(
      `SELECT tax_document_id FROM tax.eway_bill WHERE id = $1`,
      [ewb.body.id],
    );
    expect(ewbRow!.tax_document_id).toBe(doc!.id);
    await h.runJob('fin.gst_provider_queue');
    const full = await h
      .http()
      .get(api(`/tax-documents/${doc!.id}`))
      .set(w.fc.auth)
      .expect(200);
    expect(full.body.einvoice).toMatchObject({
      status: 'generated',
      irn: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const j = await journal('tax.tax_document', doc!.id);
    expect(role(j!.lines, 'input_tax')).toEqual({ debit: 100, credit: 0 });
    expect(role(j!.lines, 'output_igst')).toEqual({ debit: 0, credit: 100 });
  });

  it('an intra-GSTIN transfer needs no e-way bill', async () => {
    await seedStock(h, skus[2]!.id, w.org.locations.wh, 5);
    const sup = await h.user([
      { role: 'WAREHOUSE_SUPERVISOR', scopeType: 'location', scopeId: w.org.locations.wh },
    ]);
    const tr = await h
      .http()
      .post('/api/v1/admin/inv/transfers')
      .set(w.merch.auth)
      .send({
        fromLocationId: w.org.locations.wh,
        toLocationId: w.org.locations.del,
        transferType: 'replenishment',
        lines: [{ skuId: skus[2]!.id, qty: 5 }],
      })
      .expect(201);
    await h.http().post(`/api/v1/admin/inv/transfers/${tr.body.id}/approve`).set(w.merch.auth).expect(200);
    await h.http().post(`/api/v1/admin/inv/transfers/${tr.body.id}/pick`).set(sup.auth).expect(200);
    await h
      .http()
      .post(`/api/v1/admin/inv/transfers/${tr.body.id}/dispatch`)
      .set(sup.auth)
      .send({})
      .expect(200);
  });
});

describe('Messaging adapters (I4-I6)', () => {
  const signer = () => h.app.get(WebhookSigner);
  const webhook = (channel: string, body: object, sig = signer().sign(body)) =>
    h.http().post(`/api/v1/webhooks/${channel}`).set('x-enzi-signature', sig).send(body);

  async function templates() {
    const code = `FIN_TEST_${uniq()}`;
    for (const channel of ['whatsapp', 'email'])
      await h.db.query(
        `INSERT INTO msg.template (id, code, channel, subject, body, variables, category, status)
         VALUES ($1, $2, $3, $4, 'Order {{orderNo}} has shipped', '["orderNo"]', 'transactional', 'approved')`,
        [uuidv7(), code, channel, channel === 'email' ? 'Your order {{orderNo}}' : null],
      );
    return code;
  }

  it('falls back to e-mail when a transactional WhatsApp message fails to send', async () => {
    const msg = h.app.get(MessagingService);
    const routing = h.app.get<RoutingMessageProvider>(MESSAGE_PROVIDER);
    const wa = new StubChannelProvider('wa-bsp', 'whatsapp');
    const email = new StubChannelProvider('email-api', 'email');
    routing.use('whatsapp', wa).use('email', email);
    const code = await templates();
    const relatedId = uuidv7();
    const sent = await h.db.tx(() =>
      msg.send({
        templateCode: code,
        channel: 'whatsapp',
        recipient: phone(),
        variables: { orderNo: 'ORD-1' },
        relatedType: 'test.fallback',
        relatedId,
        fallbackEmail: 'asha@example.com',
      }),
    );
    wa.failNext(1);
    await msg.dispatchQueued(10, [sent.id]);
    const rows = await h.db.query<{ id: string; channel: string; status: string; recipient: string }>(
      `SELECT id, channel, status, recipient FROM msg.message WHERE related_type = 'test.fallback' AND related_id = $1 ORDER BY created_at`,
      [relatedId],
    );
    expect(rows.map((r) => [r.channel, r.status])).toEqual([
      ['whatsapp', 'failed'],
      ['email', 'queued'],
    ]);
    await msg.dispatchQueued(10, [rows[1]!.id]);
    expect(email.sent.at(-1)).toMatchObject({
      recipient: 'asha@example.com',
      body: 'Order ORD-1 has shipped',
    });

    // Delivery webhook: signature checked, idempotent per event id.
    const pmid = email.sent.at(-1)!.providerMessageId;
    const body = { eventId: uniq('ev-'), providerMessageId: pmid, status: 'delivered' };
    expect((await webhook('email', body, 'bad')).status).toBe(401);
    // M8: the signature covers a timestamp; a correctly signed but 10-minute-old request is a replay.
    expect((await webhook('email', body, signer().sign(body, Date.now() - 600_000))).status).toBe(401);
    // ...and a signature over a different body does not verify.
    expect((await webhook('email', body, signer().sign({ ...body, status: 'failed' }))).status).toBe(401);
    expect((await webhook('email', body)).body).toMatchObject({ duplicate: false });
    expect((await webhook('email', body)).body).toMatchObject({ duplicate: true });
    const after = await h.db.one<{ status: string }>(`SELECT status FROM msg.message WHERE id = $1`, [
      rows[1]!.id,
    ]);
    expect(after!.status).toBe('delivered');
  });

  it('a WhatsApp delivery failure reported by the BSP webhook falls back to e-mail', async () => {
    const msg = h.app.get(MessagingService);
    const code = await templates();
    const relatedId = uuidv7();
    const sent = await h.db.tx(() =>
      msg.send({
        templateCode: code,
        channel: 'whatsapp',
        recipient: phone(),
        variables: { orderNo: 'ORD-2' },
        relatedType: 'test.fallback',
        relatedId,
        fallbackEmail: 'ravi@example.com',
      }),
    );
    await msg.dispatchQueued(10, [sent.id]);
    const wa = await h.db.one<{ provider_message_id: string; status: string }>(
      `SELECT provider_message_id, status FROM msg.message WHERE id = $1`,
      [sent.id],
    );
    expect(wa!.status).toBe('sent');
    const r = await webhook('whatsapp', {
      eventId: uniq('ev-'),
      providerMessageId: wa!.provider_message_id,
      status: 'failed',
      error: 'user not on WhatsApp',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.fallbackMessageId).toBeTruthy();
    const fb = await h.db.one<{ channel: string; recipient: string; status: string }>(
      `SELECT channel, recipient, status FROM msg.message WHERE id = $1`,
      [r.body.fallbackMessageId],
    );
    expect(fb).toEqual({ channel: 'email', recipient: 'ravi@example.com', status: 'queued' });
  });

  it('an OMS order notification on WhatsApp falls back to the customer e-mail when it fails', async () => {
    const msg = h.app.get(MessagingService);
    const s = await onlineStyle(h, ow, '999');
    const sku = s.skus[0]!.id;
    await stockAt(h, sku, ow.org.locations.wh, 5);
    const email = `${uniq('buyer').toLowerCase()}@example.com`;
    const placed = await guestOrder(h, [{ skuId: sku, qty: 1 }], { email });
    await pay(h, placed.gatewayOrderRef);
    const wa = await h.db.one<{ id: string; fallback_recipient: string | null }>(
      `SELECT m.id, m.fallback_recipient FROM msg.message m JOIN msg.template t ON t.id = m.template_id
       WHERE m.related_id = $1 AND t.code = 'OMS_ORDER_CONFIRMED' AND m.channel = 'whatsapp'`,
      [placed.orderId],
    );
    expect(wa?.fallback_recipient).toBe(email);
    await msg.dispatchQueued(10, [wa!.id]);
    const sent = await h.db.one<{ provider_message_id: string }>(
      `SELECT provider_message_id FROM msg.message WHERE id = $1`,
      [wa!.id],
    );
    const r = await webhook('whatsapp', {
      eventId: uniq('ev-'),
      providerMessageId: sent!.provider_message_id,
      status: 'failed',
      error: 'user not on WhatsApp',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const fb = await h.db.one<{ channel: string; recipient: string; related_id: string }>(
      `SELECT channel, recipient, related_id FROM msg.message WHERE id = $1`,
      [r.body.fallbackMessageId],
    );
    expect(fb).toEqual({ channel: 'email', recipient: email, related_id: placed.orderId });
  });
});
