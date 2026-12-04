import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { PoService } from '../../src/modules/src/index.js';
import { RequestContext } from '../../src/platform/context/request-context.js';
import { seedChart } from './fin.js';
import { type Harness } from './harness.js';
import { inDays, styleColour } from './src.js';
import { type WmsWorld, wmsWorld } from './wms.js';

type User = Awaited<ReturnType<Harness['user']>>;

export interface LgxWorld extends WmsWorld {
  sg: string;
  /** Finance Controller (customs clear, waive, finalise, write-off). */
  fc: User;
  /** AP accountant scoped to IN (enters duty and charges, cannot finalise). */
  ap: User;
}

export const DOCS = [
  'commercial_invoice',
  'packing_list',
  'bl_awb',
  'certificate_of_origin',
  'bill_of_entry',
  'insurance_certificate',
  'inspection_certificate',
] as const;

/**
 * WMS world (org, warehouse, virtual in-transit location owned by IN, logistics and warehouse users) plus Finance,
 * reference FX rates and the FIN chart for SG and IN (intercompany invoice and landed-cost postings).
 */
export async function lgxWorld(h: Harness): Promise<LgxWorld> {
  const w = await wmsWorld(h);
  const sg = w.src.fx.legalEntities.sg;
  const fc = w.src.fc;
  await seedChart(h, fc, sg);
  await seedChart(h, fc, w.inLe);
  const ap = await h.user([{ role: 'AP_ACCOUNTANT', scopeType: 'legal_entity', scopeId: w.inLe }]);
  for (const [from, to, rate] of [
    ['USD', 'SGD', '1.35'],
    ['SGD', 'INR', '62.5'],
    ['USD', 'INR', '84'],
  ] as const)
    await h.db.query(
      `INSERT INTO org.fx_rate (id, from_currency, to_currency, rate_date, rate, rate_type, source)
       VALUES ($1,$2,$3,'2025-01-01',$4,'reference','test') ON CONFLICT DO NOTHING`,
      [randomUUID(), from, to, rate],
    );
  return { ...w, sg, fc, ap };
}

export interface ReleasedPo {
  id: string;
  /** PO lines S / M / L with their SKUs. */
  lines: { id: string; skuId: string }[];
}

/** An issued FG PO (SG buys, ships to the IN warehouse), 100 per size, with `released` released per line (QA). */
export async function releasedPo(
  h: Harness,
  w: LgxWorld,
  released: number[],
  unitPrice = '6',
): Promise<ReleasedPo> {
  const sc = await styleColour(h, w.src, true);
  const res = await h
    .http()
    .post('/api/v1/admin/src/purchase-orders')
    .set(w.src.sm.auth)
    .send({
      poType: 'finished_goods',
      supplierId: w.src.supplierId,
      legalEntityId: w.sg,
      shipToLocationId: w.wh,
      exFactoryDate: inDays(60),
      matrix: [
        {
          styleColourId: sc.styleColourId,
          unitPrice,
          sizes: w.src.sizes.map((s) => ({ sizeId: s.id, qty: '100' })),
        },
      ],
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const po = res.body as { id: string; lines: { id: string; skuId: string }[] };
  const sub = await h
    .http()
    .post(`/api/v1/admin/src/purchase-orders/${po.id}/submit`)
    .set(w.src.sm.auth)
    .expect(200);
  await h
    .http()
    .post(`/api/v1/admin/approvals/${sub.body.approvalRequestId}/decision`)
    .set(w.src.founder.auth)
    .send({ decision: 'approve' })
    .expect(200);
  await h.http().post(`/api/v1/admin/src/purchase-orders/${po.id}/issue`).set(w.src.sm.auth).expect(200);
  const svc = h.app.get(PoService);
  for (const [i, qty] of released.entries())
    if (qty > 0)
      await RequestContext.asSystem(() =>
        svc.recordReleased(po.lines[i]!.id, String(qty), { type: 'qa.lot', id: randomUUID() }),
      );
  return { id: po.id, lines: po.lines.map((l) => ({ id: l.id, skuId: l.skuId })) };
}

/** A stored file (presign, PUT, confirm), ready to attach. */
export async function storedFile(h: Harness, user: User, name = 'doc.pdf') {
  const jpg = name.endsWith('.jpg');
  const bytes = jpg ? Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]) : Buffer.from('%PDF-');
  const f = await h
    .http()
    .post('/api/v1/admin/files')
    .set(user.auth)
    .send({
      originalName: name,
      mimeType: jpg ? 'image/jpeg' : 'application/pdf',
      sizeBytes: 5,
      retentionClass: 'invoice_8y',
    })
    .expect(201);
  const u = new URL(f.body.uploadUrl);
  await h
    .http()
    .put(u.pathname + u.search)
    .set('content-type', 'application/octet-stream')
    .send(bytes)
    .expect(204);
  await h.http().post(`/api/v1/admin/files/${f.body.file.id}/confirm`).set(user.auth).expect(200);
  return f.body.file.id as string;
}

export const LGX = '/api/v1/admin/lgx';

/** Create a shipment as the Logistics Coordinator. */
export async function createShipment(
  h: Harness,
  w: LgxWorld,
  lines: { poLineId: string; qty: number; grossWeightKg?: string; cartons?: number }[],
  extra: Record<string, unknown> = {},
) {
  const res = await h
    .http()
    .post(`${LGX}/shipments`)
    .set(w.lc.auth)
    .send({
      mode: 'sea',
      originCountry: 'VN',
      originPort: 'VNSGN',
      destinationPort: 'INNSA',
      destinationLocationId: w.wh,
      inTransitLocationId: w.inTransitLocationId,
      etd: inDays(1),
      eta: inDays(25),
      lines,
      ...extra,
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as {
    id: string;
    shipmentNo: string;
    status: string;
    lines: { id: string; poLineId: string; skuId: string; qtyShipped: number }[];
  };
}

export async function bookAndDepart(h: Harness, w: LgxWorld, id: string) {
  await h.http().post(`${LGX}/shipments/${id}/book`).set(w.lc.auth).send({ bookingRef: 'BK-1' }).expect(200);
  const d = await h.http().post(`${LGX}/shipments/${id}/depart`).set(w.lc.auth).send({ blAwbNo: 'BL-1' });
  expect(d.status, JSON.stringify(d.body)).toBe(200);
  return d.body;
}

export async function addDocs(h: Harness, w: LgxWorld, id: string, types: readonly string[] = DOCS) {
  for (const t of types) {
    const fileId = await storedFile(h, w.lc, `${t}.pdf`);
    const r = await h
      .http()
      .post(`${LGX}/shipments/${id}/documents`)
      .set(w.lc.auth)
      .send({ docType: t, docNo: `${t.toUpperCase()}-${id.slice(-6)}`, docDate: inDays(0), fileId });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  }
}

export async function customsEntry(h: Harness, w: LgxWorld, id: string, body: Record<string, unknown> = {}) {
  const r = await h
    .http()
    .put(`${LGX}/shipments/${id}/customs-entry`)
    .set(w.ap.auth)
    .send({
      billOfEntryNo: `BE${id.replace(/-/g, '').slice(-10)}`,
      beDate: inDays(0),
      portCode: 'INNSA1',
      assessableValueInr: '100000',
      bcdAmount: '1000',
      swsAmount: '100',
      igstAmount: '2000',
      ...body,
    });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}

/** Depart, arrive, documents, bill of entry and clearance. */
export async function toCleared(h: Harness, w: LgxWorld, id: string, opts: { departed?: boolean } = {}) {
  if (!opts.departed) await bookAndDepart(h, w, id);
  await h.http().post(`${LGX}/shipments/${id}/arrive`).set(w.lc.auth).send({}).expect(200);
  await addDocs(h, w, id);
  await customsEntry(h, w, id);
  const c = await h.http().post(`${LGX}/shipments/${id}/clear-customs`).set(w.lc.auth).send({});
  expect(c.status, JSON.stringify(c.body)).toBe(200);
  return c.body as { clearance: { lines: { shipmentLineId: string; importerUnitCost: string }[] } };
}
