import { randomUUID } from 'node:crypto';
import { uuidv7 } from '@enzi/domain-kernel';
import { expect } from 'vitest';
import { StockService } from '../../src/modules/inv/index.js';
import { PoService } from '../../src/modules/src/index.js';
import { RequestContext } from '../../src/platform/context/request-context.js';
import { type Harness, uniq } from './harness.js';
import { inDays, srcWorld, styleColour, type SrcWorld } from './src.js';

type User = Awaited<ReturnType<Harness['user']>>;

export interface WmsWorld {
  src: SrcWorld;
  wh: string;
  mum: string;
  inLe: string;
  inTransitLocationId: string;
  sup: User;
  op: User;
  ho: User;
  lc: User;
  qc: User;
  merch: User;
}

/** Org with a warehouse, a virtual in-transit location (owner IN) and the warehouse roles. */
export async function wmsWorld(h: Harness): Promise<WmsWorld> {
  const src = await srcWorld(h);
  const wh = src.fx.locations.wh;
  const inTransitLocationId = uuidv7();
  await h.db.query(
    `INSERT INTO org.location (id, code, name, type, legal_entity_id) VALUES ($1,$2,'Virtual in transit IN','in_transit',$3)`,
    [inTransitLocationId, `TR-${uniq()}`.slice(0, 20), src.fx.legalEntities.in],
  );
  return {
    src,
    wh,
    mum: src.fx.locations.mum,
    inLe: src.fx.legalEntities.in,
    inTransitLocationId,
    sup: await h.user([{ role: 'WAREHOUSE_SUPERVISOR', scopeType: 'location', scopeId: wh }]),
    op: await h.user([{ role: 'WAREHOUSE_OPERATOR', scopeType: 'location', scopeId: wh }]),
    ho: await h.user([{ role: 'HO_INVENTORY_CONTROLLER' }]),
    lc: await h.user([{ role: 'LOGISTICS_COORDINATOR' }]),
    qc: await h.user([{ role: 'QC_MANAGER' }]),
    merch: src.merch,
  };
}

/**
 * An issued finished-goods PO (SG buys, ships to the IN warehouse) with released and shipped quantities per line, and
 * the SKUs with barcodes. Shipping is recorded the way LGX will (recordShipped), since LGX is not built yet.
 */
export async function shippedPo(h: Harness, w: WmsWorld, shipped: string[]) {
  const sc = await styleColour(h, w.src, true);
  const res = await h
    .http()
    .post('/api/v1/admin/src/purchase-orders')
    .set(w.src.sm.auth)
    .send({
      poType: 'finished_goods',
      supplierId: w.src.supplierId,
      legalEntityId: w.src.fx.legalEntities.sg,
      shipToLocationId: w.wh,
      exFactoryDate: inDays(60),
      matrix: [
        {
          styleColourId: sc.styleColourId,
          unitPrice: '6',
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
  const shipmentId = randomUUID();
  for (const [i, qty] of shipped.entries()) {
    const lineId = po.lines[i]!.id;
    await RequestContext.asSystem(() =>
      svc.recordReleased(lineId, qty, { type: 'qa.lot', id: randomUUID() }),
    );
    await RequestContext.asSystem(() =>
      svc.recordShipped(lineId, qty, { type: 'lgx.shipment', id: shipmentId }),
    );
  }
  const style = await h.http().get(`/api/v1/admin/pim/styles/${sc.styleId}`).set(w.merch.auth).expect(200);
  const skus = style.body.skus as { id: string; primaryBarcode: string }[];
  const barcodeOf = (skuId: string) => skus.find((s) => s.id === skuId)!.primaryBarcode;
  return { po, shipmentId, styleId: sc.styleId, skus, barcodeOf };
}

/** Goods owned by IN, in transit at the virtual location (what LGX posts at customs clearance). */
export async function inTransit(h: Harness, w: WmsWorld, skuId: string, qty: number, unitCost = '500') {
  return h.app.get(StockService).post({
    movementType: 'ownership_transfer_in',
    skuId,
    locationId: w.inTransitLocationId,
    stockStatus: 'in_transit',
    ownerLegalEntityId: w.inLe,
    qty,
    unitCost,
    sourceType: 'test.lgx',
    sourceId: uuidv7(),
  });
}

/** A stored photo (presign → PUT → confirm), ready to attach. */
export async function photo(h: Harness, user: User) {
  const f = await h
    .http()
    .post('/api/v1/admin/files')
    .set(user.auth)
    .send({ originalName: 'carton.jpg', mimeType: 'image/jpeg', sizeBytes: 3, retentionClass: 'photo_2y' })
    .expect(201);
  const u = new URL(f.body.uploadUrl);
  await h
    .http()
    .put(u.pathname + u.search)
    .set('content-type', 'application/octet-stream')
    .send(Buffer.from([0xff, 0xd8, 0xff]))
    .expect(204);
  await h.http().post(`/api/v1/admin/files/${f.body.file.id}/confirm`).set(user.auth).expect(200);
  return f.body.file.id as string;
}

/** Balances of one SKU at a location, keyed `${binCode}:${status}`. */
export async function byBin(h: Harness, skuId: string, locationId: string) {
  const rows = (await RequestContext.asSystem(() =>
    h.app.get(StockService).balances({ skuId, locationId, limit: 100 }),
  )) as { binCode: string; stockStatus: string; qtyOnHand: string }[];
  const out: Record<string, number> = {};
  for (const r of rows) out[`${r.binCode}:${r.stockStatus}`] = Number(r.qtyOnHand);
  return out;
}

/** Idempotency-Key header for handheld (store surface) POSTs. */
export const idem = () => ({ 'Idempotency-Key': randomUUID() });
