import { uuidv7 } from '@enzi/domain-kernel';
import { StockService } from '../../src/modules/inv/index.js';
import { devMasters, type DevRef } from './dev.js';
import { type Fixture, type Harness, uniq } from './harness.js';

type User = Awaited<ReturnType<Harness['user']>>;

export interface InvWorld {
  org: Fixture;
  ref: DevRef;
  merch: User;
  /** A virtual in-transit location (for SG-owned goods in transit). */
  inTransitLocationId: string;
}

/** Organisation, PIM masters and a merchandiser for INV tests. */
export async function invWorld(h: Harness): Promise<InvWorld> {
  const org = await h.org();
  const merch = await h.user([{ role: 'MERCHANDISER' }]);
  const ref = await devMasters(h, merch);
  const inTransitLocationId = uuidv7();
  await h.db.query(
    `INSERT INTO org.location (id, code, name, type, legal_entity_id) VALUES ($1,$2,'Virtual in transit','in_transit',$3)`,
    [inTransitLocationId, `TR-${uniq()}`.slice(0, 20), org.legalEntities.in],
  );
  return { org, ref, merch, inTransitLocationId };
}

/** A new style with one colourway; returns its S/M/L SKUs with barcodes. */
export async function newSkus(h: Harness, w: InvWorld, categoryId = w.ref.categoryId) {
  const st = await h
    .http()
    .post('/api/v1/admin/pim/styles')
    .set(w.merch.auth)
    .send({
      styleCode: `IV${uniq().slice(-6)}`,
      name: 'Inventory Legging',
      categoryId,
      gender: 'women',
      seasonId: w.ref.seasonId,
      sizeScaleId: w.ref.scaleId,
    })
    .expect(201);
  await h
    .http()
    .post(`/api/v1/admin/pim/styles/${st.body.id}/colours`)
    .set(w.merch.auth)
    .send({ colourId: w.ref.colourIds[0] })
    .expect(201);
  const full = await h.http().get(`/api/v1/admin/pim/styles/${st.body.id}`).set(w.merch.auth).expect(200);
  return {
    styleId: st.body.id as string,
    skus: full.body.skus as { id: string; skuCode: string; primaryBarcode: string }[],
  };
}

/** A fresh leaf category under WOMEN (section counts are scoped by category). */
export async function newCategory(h: Harness, w: InvWorld) {
  const root = await h.db.one<{ id: string }>(`SELECT id FROM pim.category WHERE code = 'WOMEN'`);
  const res = await h
    .http()
    .post('/api/v1/admin/pim/categories')
    .set(w.merch.auth)
    .send({ parentId: root!.id, code: `SEC_${uniq().slice(-6)}`, name: 'Count section' })
    .expect(201);
  return res.body.id as string;
}

/** Put available stock somewhere (valued receipt as an adjustment gain). */
export async function seedStock(
  h: Harness,
  skuId: string,
  locationId: string,
  qty: number,
  unitCost = '400',
) {
  return h.app.get(StockService).post({
    movementType: 'adjustment_gain',
    skuId,
    locationId,
    stockStatus: 'available',
    qty,
    unitCost,
    sourceType: 'test.seed',
    sourceId: uuidv7(),
  });
}

export async function onHand(h: Harness, skuId: string, locationId: string) {
  return h.app.get(StockService).onHand(skuId, locationId);
}
