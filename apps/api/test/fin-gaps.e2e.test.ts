import { randomBytes } from 'node:crypto';
import { uuidv7 } from '@enzi/domain-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ENV, type Env } from '../src/platform/config/env.js';
import { decrypt, encrypt, keyringFromEnv } from '../src/platform/iam/crypto.js';
import { ReencryptService } from '../src/platform/iam/reencrypt.service.js';
import { phone } from './support/crm.js';
import { seedChart, supplier } from './support/fin.js';
import { Harness, uniq } from './support/harness.js';
import { seedStock } from './support/inv.js';
import {
  bookAndDispatch,
  C,
  guestOrder,
  idem,
  omsWorld,
  type OmsWorld,
  order,
  pack,
  pay,
  pick,
  type SellableStyle,
  sellableStyle as onlineStyle,
  stockAt,
} from './support/oms.js';
import { cart, now, openSession, post, posWorld, type PosWorld, sellableStyle } from './support/pos.js';
import { deliveredOrder, getReturn, R, receiveReturn, signIn } from './support/rtn.js';

const h = new Harness();
let w: PosWorld;
let ow: OmsWorld;
let os: SellableStyle;
let skus: { id: string; skuCode: string; barcode: string }[];
let sessionId: string;
let posGstin: string;
let whGstin: string;

const api = (p: string) => `/api/v1/admin${p}`;
type Line = { line_role: string; debit: string; credit: string };

async function journal(sourceType: string, sourceId: string) {
  const j = await h.db.one<{ id: string; event_type: string }>(
    `SELECT id, event_type FROM fin.journal_entry WHERE source_type = $1 AND source_id = $2 AND kind = 'auto'`,
    [sourceType, sourceId],
  );
  if (!j) return null;
  const lines = await h.db.query<Line>(
    `SELECT l.line_role, l.debit, l.credit FROM fin.journal_line l WHERE l.journal_id = $1 ORDER BY l.line_no`,
    [j.id],
  );
  return { ...j, lines };
}
const sum = (lines: Line[], side: 'debit' | 'credit') =>
  lines.reduce((s, l) => s + Number(l[side]), 0).toFixed(4);
const role = (lines: Line[], r: string) => {
  const l = lines.find((x) => x.line_role === r);
  return l ? { debit: Number(l.debit), credit: Number(l.credit) } : null;
};

/** Net value of the INV movements of a source (negative = goods out). */
async function movementValue(sourceType: string, sourceId: string, types?: string[]) {
  const r = await h.db.one<{ v: string }>(
    `SELECT coalesce(sum(value), 0)::text AS v FROM inv.stock_movement
     WHERE source_type = $1 AND source_id = $2 AND ($3::text[] IS NULL OR movement_type = ANY($3::text[]))`,
    [sourceType, sourceId, types ?? null],
  );
  return Number(r!.v);
}

async function taxDoc(sourceType: string, sourceId: string, docKind = 'tax_invoice') {
  return (await h.db.one<{ id: string; doc_no: string; total: string; doc_date: string }>(
    `SELECT id, doc_no, total::text, to_char(doc_date, 'YYYY-MM-DD') AS doc_date FROM tax.tax_document
     WHERE source_type = $1 AND source_id = $2 AND doc_kind = $3`,
    [sourceType, sourceId, docKind],
  ))!;
}

/** Customer-advance balance (Dr − Cr) over the journals of one online order. */
async function advanceBalance(legalEntityId: string, orderId: string) {
  const r = await h.db.one<{ v: string }>(
    `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS v
     FROM fin.journal_line l JOIN fin.journal_entry j ON j.id = l.journal_id JOIN fin.account a ON a.id = l.account_id
     WHERE j.legal_entity_id = $1 AND a.system_role = 'customer_advance' AND (
       (j.source_type = 'om.online_order' AND j.source_id = $2)
       OR (j.source_type = 'om.cancellation' AND j.source_id IN (SELECT id FROM om.cancellation WHERE order_id = $2))
       OR (j.source_type = 'tax.tax_document' AND j.source_id IN (SELECT id FROM tax.tax_document WHERE source_group_id = $2)))`,
    [legalEntityId, orderId],
  );
  return Number(r!.v);
}

const regOf = async (locationId: string) =>
  (await h.db.one<{ tax_registration_id: string }>(
    `SELECT tax_registration_id FROM org.location WHERE id = $1`,
    [locationId],
  ))!.tax_registration_id;

beforeAll(async () => {
  await h.start();
  w = await posWorld(h);
  await seedChart(h, w.fc, w.org.legalEntities.in);
  ({ skus } = await sellableStyle(h, w));
  sessionId = await openSession(h, w);
  posGstin = await regOf(w.org.locations.mum);

  ow = await omsWorld(h);
  await seedChart(h, w.fc, ow.org.legalEntities.in);
  whGstin = await regOf(ow.org.locations.wh);
  await h.series('ECOM_INVOICE', ow.org.legalEntities.in, `E${uniq().slice(-3)}`, {
    gapFree: true,
    taxRegistrationId: whGstin,
  });
  // Online returns raise a GST credit note against the fulfilment invoice (0032).
  await h.series('ECOM_CREDIT_NOTE', ow.org.legalEntities.in, `N${uniq().slice(-3)}`, {
    gapFree: true,
    taxRegistrationId: whGstin,
  });
  os = await onlineStyle(h, ow, '1050');
  for (const k of os.skus) await stockAt(h, k.id, ow.org.locations.wh, 10);
}, 180_000);
afterAll(() => h.stop());

let posSaleId: string;
let returnSaleId: string;

describe('FIN gap 1: COGS on sales and returns (§5.10.4, §6.7, §6.8)', () => {
  it('a POS sale posts Dr COGS / Cr inventory at the value of its INV sale movements', async () => {
    posSaleId = await cart(h, w, sessionId);
    await post(h, w.staff, `/sales/${posSaleId}/lines`, { skuId: skus[0]!.id, qty: 2 }).expect(200);
    await post(h, w.staff, `/sales/${posSaleId}/payments`, { tenderType: 'cash', tendered: '2100' }).expect(
      200,
    );
    const done = await post(h, w.staff, `/sales/${posSaleId}/complete`, { clientTimestamp: now() }, w.device);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    await h.drainEvents();

    const value = -(await movementValue('pos.sale', posSaleId, ['sale']));
    expect(value).toBe(800); // 2 × weighted average 400
    const j = await journal('tax.tax_document', (await taxDoc('pos.sale', posSaleId)).id);
    expect(sum(j!.lines, 'debit')).toBe(sum(j!.lines, 'credit'));
    expect(role(j!.lines, 'cogs')).toEqual({ debit: value, credit: 0 });
    expect(role(j!.lines, 'inventory')).toEqual({ debit: 0, credit: value });
    expect(role(j!.lines, 'revenue')).toEqual({ debit: 0, credit: 2000 });
  });

  it('a store return reverses COGS at the value of its INV sale_return movements', async () => {
    const ret = await post(h, w.staff, '/returns', { sessionId, originalSaleId: posSaleId, phone: phone() });
    expect(ret.status, JSON.stringify(ret.body)).toBe(201);
    returnSaleId = ret.body.id;
    const orig = await h.http().get(`/api/v1/store/pos/sales/${posSaleId}`).set(w.staff.auth).expect(200);
    const r1 = await post(h, w.staff, `/returns/${returnSaleId}/lines`, {
      originalSaleLineId: orig.body.lines[0].id,
      qty: 1,
      reasonCode: 'SIZE',
    }).expect(200);
    await post(h, w.staff, `/returns/${returnSaleId}/inspect`, {
      lines: [{ lineId: r1.body.lines[0].id, outcome: 'resaleable' }],
    }).expect(200);
    const done = await post(
      h,
      w.staff,
      `/returns/${returnSaleId}/complete`,
      { clientTimestamp: now() },
      w.device,
    );
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    await h.drainEvents();

    const value = await movementValue('pos.sale', returnSaleId, ['sale_return']);
    expect(value).toBe(400);
    const j = await journal('tax.tax_document', (await taxDoc('pos.sale', returnSaleId, 'credit_note')).id);
    expect(sum(j!.lines, 'debit')).toBe(sum(j!.lines, 'credit'));
    expect(role(j!.lines, 'inventory')).toEqual({ debit: value, credit: 0 });
    expect(role(j!.lines, 'cogs')).toEqual({ debit: 0, credit: value });
  });

  it('an online return restocked after inspection reverses COGS at the return receipt value', async () => {
    const auth = await signIn(h, phone());
    const a = os.skus[1]!.id;
    const d = await deliveredOrder(h, ow, os, auth, [{ skuId: a, qty: 2 }]);
    // The shipment journal carries COGS at the fulfilment's online_dispatch value.
    const ship = await journal('tax.tax_document', (await taxDoc('om.fulfilment', d.fulfilmentId)).id);
    const dispatched = -(await movementValue('oms.fulfilment', d.fulfilmentId, ['online_dispatch']));
    expect(dispatched).toBe(800);
    expect(role(ship!.lines, 'cogs')).toEqual({ debit: dispatched, credit: 0 });
    expect(role(ship!.lines, 'inventory')).toEqual({ debit: 0, credit: dispatched });
    expect(await advanceBalance(ow.org.legalEntities.in, d.orderId)).toBe(0);

    const res = await h
      .http()
      .post(`${C}/me/orders/${d.orderNo}/returns`)
      .set(auth)
      .set(idem())
      .send({ unwornWithTags: true, lines: [{ orderLineId: d.lines[0]!.id, qty: 1, reasonCode: 'SIZE' }] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const barcode = os.skus.find((k) => k.id === a)!.primaryBarcode;
    await receiveReturn(h, ow, res.body.receiptId, [{ barcode, qty: 1 }]);
    const r = await getReturn(h, ow, res.body.id);
    await h
      .http()
      .post(`${R}/returns/${r.id}/inspect`)
      .set(ow.op.auth)
      .send({ lines: [{ lineId: r.lines[0]!.id, outcome: 'resaleable' }] })
      .expect(200);
    await h.http().post(`${R}/returns/${r.id}/complete`).set(ow.op.auth).expect(200);
    await h.drainEvents();

    const restocked =
      (await movementValue('wms.inbound_receipt', res.body.receiptId)) +
      (await movementValue('rtn.return', r.id));
    expect(restocked).toBe(400);
    const j = await journal('rtn.return', r.id);
    expect(j!.event_type).toBe('rtn.return.completed');
    expect(role(j!.lines, 'inventory')).toEqual({ debit: restocked, credit: 0 });
    expect(role(j!.lines, 'cogs')).toEqual({ debit: 0, credit: restocked });
  });
});

describe('FIN gap 2: customer advance release (§6.8)', () => {
  it('pay → partial cancel → ship the rest: the advance account nets to zero for the order', async () => {
    const [A, B] = [os.skus[0]!.id, os.skus[2]!.id];
    const placed = await guestOrder(h, [
      { skuId: A, qty: 1 },
      { skuId: B, qty: 1 },
    ]);
    await pay(h, placed.gatewayOrderRef);
    await h.drainEvents();
    const le = ow.org.legalEntities.in;
    expect(await advanceBalance(le, placed.orderId)).toBe(-Number(placed.amount));

    const lineB = placed.lines.find((l) => l.skuId === B)!.id;
    const c = await h
      .http()
      .post(`${C}/me/orders/${placed.orderNo}/lines/${lineB}/cancel`)
      .set(placed.auth)
      .set(idem())
      .send({});
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.refundMethod).toBe('store_credit');
    await h.drainEvents();
    const rel = await journal('om.cancellation', c.body.cancellationId);
    expect(rel!.event_type).toBe('om.order_line.cancelled');
    expect(role(rel!.lines, 'customer_advance')).toEqual({ debit: Number(c.body.refundAmount), credit: 0 });
    expect(role(rel!.lines, 'store_credit_liability')).toEqual({
      debit: 0,
      credit: Number(c.body.refundAmount),
    });

    const o = await order(h, ow, placed.orderId);
    const f = o.fulfilments.find((x) => x.status !== 'cancelled')!;
    await pick(h, ow, f.pickListId!, new Map(os.skus.map((k) => [k.id, k.primaryBarcode])), [A]);
    await h.drainEvents();
    const pkg = await pack(h, ow, f.pickListId!, f.id, [{ skuId: A, qty: 1 }]);
    await bookAndDispatch(h, ow, f.id, pkg);
    await h.drainEvents();

    const inv = await taxDoc('om.fulfilment', f.id);
    expect(Number(inv.total) + Number(c.body.refundAmount)).toBe(Number(placed.amount));
    expect(await advanceBalance(le, placed.orderId)).toBe(0);
    // One release journal per cancellation, however many line events carried it.
    const n = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM fin.journal_entry WHERE source_type = 'om.cancellation' AND source_id = $1`,
      [c.body.cancellationId],
    );
    expect(n!.n).toBe(1);
  });
});

describe('FIN gap 3: GSTR-1 export (§8.2 FIN tax/gstr1-export)', () => {
  let ka: string;

  it('exports B2B (inter-GSTIN transfer), B2CS net of the credit note, HSN and document summary for the store GSTIN', async () => {
    // An inter-GSTIN stock transfer from the warehouse (GSTIN 27) to a Karnataka store (GSTIN 29), below the e-way
    // bill threshold.
    const le = w.org.legalEntities.in;
    const pan = `AB${String.fromCharCode(65 + Math.floor(Math.random() * 26))}DE${String(Math.floor(Math.random() * 9000) + 1000)}F`;
    ka = `29${pan}1ZK`;
    const kaGst = uuidv7();
    await h.db.query(
      `INSERT INTO org.tax_registration (id, legal_entity_id, tax_type, registration_no, state_code) VALUES ($1,$2,'IN_GST',$3,'29')`,
      [kaGst, le, ka],
    );
    const blr = uuidv7();
    await h.db.query(
      `INSERT INTO org.location (id, code, name, type, legal_entity_id, tax_registration_id, city, state_code, country_code, is_sellable)
       VALUES ($1,$2,'Bengaluru store','store',$3,$4,'Bengaluru','29','IN',true)`,
      [blr, `ST-BLR-${uniq()}`, le, kaGst],
    );
    await h.series('TRANSFER_INVOICE', le, `T${uniq().slice(-3)}`, {
      gapFree: true,
      taxRegistrationId: posGstin,
    });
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
    await h.http().post(`/api/v1/admin/inv/transfers/${tr.body.id}/approve`).set(w.merch.auth).expect(200);
    await h.http().post(`/api/v1/admin/inv/transfers/${tr.body.id}/pick`).set(sup.auth).expect(200);
    const disp = await h
      .http()
      .post(`/api/v1/admin/inv/transfers/${tr.body.id}/dispatch`)
      .set(sup.auth)
      .send({});
    expect(disp.status, JSON.stringify(disp.body)).toBe(200);
    await h.drainEvents();
    const transferInv = await taxDoc('inv.transfer_order', tr.body.id);
    const posInv = await taxDoc('pos.sale', posSaleId);
    const cn = await taxDoc('pos.sale', returnSaleId, 'credit_note');
    const period = posInv.doc_date.slice(0, 7);
    expect(transferInv.doc_date.slice(0, 7)).toBe(period);

    // Only Finance with fin.tax.manage may export.
    await h
      .http()
      .post(api(`/tax/gstr1-export?period=${period}`))
      .set(w.staff.auth)
      .send({ taxRegistrationId: posGstin })
      .expect(403);
    const r = await h
      .http()
      .post(api(`/tax/gstr1-export?period=${period}`))
      .set(w.fc.auth)
      .send({ taxRegistrationId: posGstin });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const g = r.body.data;
    expect(g.gstin).toBe(w.org.gstin);
    expect(g.fp).toBe(`${period.slice(5, 7)}${period.slice(0, 4)}`);

    // B2B: the stock-transfer invoice to the Karnataka GSTIN, IGST.
    expect(g.b2b).toEqual([
      {
        ctin: ka,
        inv: [
          expect.objectContaining({
            inum: transferInv.doc_no,
            val: Number(transferInv.total),
            pos: '29',
            rchrg: 'N',
            inv_typ: 'R',
            itms: [{ num: 1, itm_det: expect.objectContaining({ rt: 5, txval: 2000, iamt: 100, camt: 0 }) }],
          }),
        ],
      },
    ]);
    // B2CS: the POS invoice (2000 taxable) less its credit note (1000), intra-state at 5 %.
    expect(g.b2cs).toEqual([
      { sply_ty: 'INTRA', pos: '27', typ: 'OE', rt: 5, txval: 1000, iamt: 0, camt: 25, samt: 25, csamt: 0 },
    ]);
    expect(g.b2cl).toEqual([]);
    expect(g.cdnr).toEqual([]);
    expect(g.cdnur).toEqual([]);
    // HSN: one code (the style's), 2 sold − 1 returned + 5 transferred.
    expect(g.hsn.data).toHaveLength(1);
    expect(g.hsn.data[0]).toMatchObject({ qty: 6, txval: 3000, iamt: 100, camt: 25, samt: 25, rt: 5 });
    // Document summary: POS invoices and transfer invoices are two series; one credit note.
    const invoices = g.doc_issue.doc_det.find((x: { doc_num: number }) => x.doc_num === 1);
    const credits = g.doc_issue.doc_det.find((x: { doc_num: number }) => x.doc_num === 5);
    expect(invoices.docs).toHaveLength(2);
    expect(invoices.docs.map((x: { from: string }) => x.from).sort()).toEqual(
      [posInv.doc_no, transferInv.doc_no].sort(),
    );
    expect(credits.docs).toEqual([
      { num: 1, from: cn.doc_no, to: cn.doc_no, totnum: 1, cancel: 0, net_issue: 1 },
    ]);

    // Stored as JSON + CSV under the invoice retention class.
    const files = await h.db.query<{ mime_type: string; retention_class: string }>(
      `SELECT mime_type, retention_class FROM doc.file_object WHERE id = ANY($1::uuid[]) ORDER BY mime_type`,
      [[r.body.jsonFileId, r.body.csvFileId]],
    );
    expect(files).toEqual([
      { mime_type: 'application/json', retention_class: 'invoice_8y' },
      { mime_type: 'text/csv', retention_class: 'invoice_8y' },
    ]);
    const list = await h
      .http()
      .get(api(`/tax/gst-returns?taxRegistrationId=${posGstin}`))
      .set(w.fc.auth)
      .expect(200);
    expect(list.body[0]).toMatchObject({ id: r.body.id, returnType: 'GSTR1', period });
  });

  it('exports the online invoice of the warehouse GSTIN in B2CS by ship-to state', async () => {
    const docs = await h.db.query<{ doc_date: string; taxable_value: string; doc_kind: string }>(
      `SELECT to_char(doc_date, 'YYYY-MM') AS doc_date, taxable_value::text, doc_kind FROM tax.tax_document
       WHERE tax_registration_id = $1 AND status = 'issued'`,
      [whGstin],
    );
    expect(docs.length).toBeGreaterThanOrEqual(3); // the delivered order, the partly cancelled one, the return credit note
    const period = docs[0]!.doc_date;
    const r = await h
      .http()
      .post(api(`/tax/gstr1-export?period=${period}&taxRegistrationId=${whGstin}`))
      .set(w.fc.auth)
      .send({});
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    // Credit notes of online returns (0032) are netted in B2CS.
    const taxable = docs.reduce(
      (s, d) => s + (d.doc_kind === 'credit_note' ? -1 : 1) * Number(d.taxable_value),
      0,
    );
    const b2cs = r.body.data.b2cs as { pos: string; sply_ty: string; txval: number }[];
    expect(b2cs.every((x) => x.pos === '27' && x.sply_ty === 'INTRA')).toBe(true);
    expect(b2cs.reduce((s, x) => s + x.txval, 0)).toBeCloseTo(taxable, 2);
    expect(r.body.data.b2b).toEqual([]);
    expect(r.body.summary.counts.b2cs).toBe(docs.length);
  });
});

describe('Platform: re-encryption of RESTRICTED columns (§13.3 key rotation)', () => {
  it('plt.reencrypt moves legacy and retired-key ciphertext to the current key, in batches', async () => {
    const env = h.app.get<Env>(ENV);
    const ring = keyringFromEnv(env);
    const legacy = Buffer.from(env.DATA_ENCRYPTION_KEY, 'base64');
    const fc = await h.user([{ role: 'FINANCE_CONTROLLER' }]);
    // A supplier bank account (text column) and a customer (bytea columns) still under the legacy v1 key.
    const s = await supplier(h, 'INR', { requester: w.fc.id, verifier: fc.id });
    await h.db.query(
      `UPDATE src.supplier_bank_account SET account_no_enc = $2, iban_enc = NULL WHERE supplier_id = $1`,
      [s.id, encrypt('001234567890', legacy)],
    );
    const customerId = uuidv7();
    await h.db.query(
      `INSERT INTO crm.customer (id, customer_no, phone_hash, phone_enc, first_name_enc, created_channel)
       VALUES ($1, $2, $3, $4, $5, 'online')`,
      [
        customerId,
        uniq('RC').slice(0, 20),
        randomBytes(32).toString('hex'),
        Buffer.from(encrypt('+919800000001', legacy), 'utf8'),
        Buffer.from(encrypt('Meera', legacy), 'utf8'),
      ],
    );
    const svc = h.app.get(ReencryptService);
    expect(svc.registered().map((x) => x.table)).toEqual(
      expect.arrayContaining([
        'crm.customer',
        'crm.customer_address',
        'hr.compensation',
        'hr.employee_bank',
        'hr.payroll_result',
        'src.supplier_bank_account',
        'iam."user"',
      ]),
    );

    const out = (await h.runJob('plt.reencrypt')) as {
      currentKid: string;
      tables: Record<string, { reencrypted: number; failed: number }>;
    };
    expect(out.currentKid).toBe(ring.currentKid);
    expect(out.tables['src.supplier_bank_account']!.reencrypted).toBeGreaterThanOrEqual(1);
    expect(out.tables['crm.customer']!.reencrypted).toBeGreaterThanOrEqual(1);

    const bank = await h.db.one<{ account_no_enc: string }>(
      `SELECT account_no_enc FROM src.supplier_bank_account WHERE supplier_id = $1`,
      [s.id],
    );
    expect(bank!.account_no_enc.startsWith(`v2:${ring.currentKid}:`)).toBe(true);
    expect(decrypt(bank!.account_no_enc, ring)).toBe('001234567890');
    const cust = await h.db.one<{ phone_enc: Buffer; first_name_enc: Buffer; last_name_enc: Buffer | null }>(
      `SELECT phone_enc, first_name_enc, last_name_enc FROM crm.customer WHERE id = $1`,
      [customerId],
    );
    expect(decrypt(cust!.phone_enc.toString('utf8'), ring)).toBe('+919800000001');
    expect(cust!.first_name_enc.toString('utf8').startsWith(`v2:${ring.currentKid}:`)).toBe(true);
    expect(cust!.last_name_enc).toBeNull();

    // A second run finds nothing of ours left to do.
    const again = await svc.run({ tables: ['src.supplier_bank_account'] });
    expect(again.tables['src.supplier_bank_account']!.reencrypted).toBe(0);

    // A retired key: a ring whose current key is new still reads the old one, and the job moves the value over.
    const rotated = {
      currentKid: 'k-next',
      keys: new Map([...ring.keys, ['k-next', randomBytes(32)]]),
      legacy: ring.legacy,
    };
    const probe = encrypt('009988776655', ring);
    await h.db.query(`UPDATE src.supplier_bank_account SET account_no_enc = $2 WHERE supplier_id = $1`, [
      s.id,
      probe,
    ]);
    const bankId = (await h.db.one<{ id: string }>(
      `SELECT id FROM src.supplier_bank_account WHERE supplier_id = $1`,
      [s.id],
    ))!.id;
    // Narrowed to our row: other tests share this database and read with the environment's keyring.
    const before = await svc.run({
      ring: rotated,
      tables: ['src.supplier_bank_account'],
      batchSize: 1,
      ids: [bankId],
    });
    expect(before.tables['src.supplier_bank_account']!.reencrypted).toBe(1);
    const moved = await h.db.one<{ account_no_enc: string }>(
      `SELECT account_no_enc FROM src.supplier_bank_account WHERE supplier_id = $1`,
      [s.id],
    );
    expect(moved!.account_no_enc.startsWith('v2:k-next:')).toBe(true);
    expect(decrypt(moved!.account_no_enc, rotated)).toBe('009988776655');
    // Put it back under the environment's key for the other tests sharing this database.
    await h.db.query(`UPDATE src.supplier_bank_account SET account_no_enc = $2 WHERE supplier_id = $1`, [
      s.id,
      encrypt('001234567890', ring),
    ]);
  });

  it('insert-only payroll results accept a ciphertext-only update from the job and nothing else', async () => {
    const env = h.app.get<Env>(ENV);
    const ring = keyringFromEnv(env);
    const legacy = Buffer.from(env.DATA_ENCRYPTION_KEY, 'base64');
    const le = w.org.legalEntities.in;
    const emp = uuidv7();
    await h.db.query(
      `INSERT INTO hr.employee (id, employee_no, legal_entity_id, full_name, employment_type, country_code, start_date)
       VALUES ($1, $2, $3, 'Re Encrypt', 'full_time', 'IN', '2026-01-01')`,
      [emp, uniq('EMP'), le],
    );
    const period = uuidv7();
    await h.db.query(
      `INSERT INTO hr.payroll_period (id, legal_entity_id, period_month) VALUES ($1, $2, '2026-03-01')`,
      [period, le],
    );
    const enc = (v: string) => Buffer.from(encrypt(v, legacy), 'utf8');
    const id = uuidv7();
    await h.db.query(
      `INSERT INTO hr.payroll_result (id, period_id, employee_id, gross_enc, net_enc, employer_cost_enc, currency)
       VALUES ($1, $2, $3, $4, $5, $6, 'INR')`,
      [id, period, emp, enc('50000.0000'), enc('45000.0000'), enc('52000.0000')],
    );
    // Still insert-only for everyone else, and for anything but the ciphertext under the job's flag.
    await expect(
      h.db.query(`UPDATE hr.payroll_result SET currency = 'INR' WHERE id = $1`, [id]),
    ).rejects.toThrow(/immutable/);
    await expect(
      h.db.tx(async () => {
        await h.db.query(`SELECT set_config('enzi.reencrypt', 'on', true)`);
        await h.db.query(`UPDATE hr.payroll_result SET provider_ref = 'x' WHERE id = $1`, [id]);
      }),
    ).rejects.toThrow(/immutable/);

    const out = await h.app.get(ReencryptService).run({ tables: ['hr.payroll_result'], ids: [id] });
    expect(out.tables['hr.payroll_result']).toEqual({ scanned: 1, reencrypted: 1, failed: 0 });
    const row = await h.db.one<{ gross_enc: Buffer; net_enc: Buffer }>(
      `SELECT gross_enc, net_enc FROM hr.payroll_result WHERE id = $1`,
      [id],
    );
    expect(row!.gross_enc.toString('utf8').startsWith(`v2:${ring.currentKid}:`)).toBe(true);
    expect(decrypt(row!.net_enc.toString('utf8'), ring)).toBe('45000.0000');
  });
});
