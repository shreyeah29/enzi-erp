import { uuidv7 } from '@enzi/domain-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RequestContext } from '../src/platform/context/request-context.js';
import { OutboxService } from '../src/platform/outbox/outbox.service.js';
import { Harness } from './support/harness.js';
import { newSkus, onHand, seedStock } from './support/inv.js';
import { inTransit, type RplWorld, rplWorld } from './support/rpl.js';

const h = new Harness();
let w: RplWorld;
let mumManager: Awaited<ReturnType<Harness['user']>>;
const api = '/api/v1/admin/rpl';

type Line = {
  id: string;
  locationId: string;
  skuId: string;
  onHand: number;
  inTransit: number;
  needQty: number;
  salesRank: number;
  proposedQty: number;
  approvedQty: number | null;
  unitsSoldWindow: number;
  transferId: string | null;
  reasonTrace: Record<string, unknown>;
};

const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);

async function norms(
  locationIds: string[],
  styleId: string,
  sizes: { sizeCode: string; minQty: number; maxQty: number }[],
) {
  return h
    .http()
    .put(`${api}/stock-norms`)
    .set(w.merch.auth)
    .send({ locationIds, grids: [{ styleId, sizes }] })
    .expect(200);
}

async function run(locationIds: string[]) {
  const res = await h
    .http()
    .post(`${api}/replenishment-runs`)
    .set(w.merch.auth)
    .send({ sourceLocationId: w.org.locations.wh, locationIds })
    .expect(201);
  return res.body as { id: string; runNo: string; status: string; lines: Line[] };
}

beforeAll(async () => {
  await h.start();
  w = await rplWorld(h);
  mumManager = await h.user([{ role: 'STORE_MANAGER', scopeType: 'location', scopeId: w.org.locations.mum }]);
});
afterAll(() => h.stop());

describe('stock norms', () => {
  it('upserts by style × size grid, copies between stores, and is view-only for store managers', async () => {
    const { styleId, skus } = await newSkus(h, w);
    const r = await norms([w.org.locations.mum], styleId, [
      { sizeCode: 'S', minQty: 2, maxQty: 6 },
      { sizeCode: 'M', minQty: 3, maxQty: 8 },
    ]);
    expect(r.body.written).toBe(2);
    // Re-upsert updates in place.
    await norms([w.org.locations.mum], styleId, [{ sizeCode: 'S', minQty: 1, maxQty: 5 }]);
    const list = await h
      .http()
      .get(`${api}/stock-norms?locationId=${w.org.locations.mum}&styleId=${styleId}`)
      .set(w.merch.auth)
      .expect(200);
    expect(list.body).toHaveLength(2);
    expect(list.body.find((n: { skuId: string }) => n.skuId === skus[0]!.id)).toMatchObject({
      minQty: 1,
      maxQty: 5,
    });

    const copy = await h
      .http()
      .post(`${api}/stock-norms/copy`)
      .set(w.merch.auth)
      .send({ fromLocationId: w.org.locations.mum, toLocationIds: [w.blr] })
      .expect(200);
    expect(copy.body.written).toBeGreaterThanOrEqual(2);

    await h
      .http()
      .put(`${api}/stock-norms`)
      .set(w.merch.auth)
      .send({ locationIds: [w.org.locations.mum], items: [{ skuId: skus[0]!.id, minQty: 5, maxQty: 2 }] })
      .expect(400);
    await h
      .http()
      .get(`${api}/stock-norms?locationId=${w.org.locations.mum}`)
      .set(mumManager.auth)
      .expect(200);
    await h
      .http()
      .put(`${api}/stock-norms`)
      .set(mumManager.auth)
      .send({ locationIds: [w.org.locations.mum], items: [{ skuId: skus[0]!.id, minQty: 1, maxQty: 2 }] })
      .expect(403);
    // Cleanup so later runs for these stores only see their own norms.
    await h.db.query(`DELETE FROM rpl.stock_norm WHERE sku_id = ANY($1::uuid[])`, [skus.map((k) => k.id)]);
  });
});

describe('replenishment runs', () => {
  it('AC-43 proposes max − (on hand + in transit) for store-SKUs at or below min, and approval creates transfers', async () => {
    const { styleId, skus } = await newSkus(h, w);
    const [s, m, l] = skus.map((k) => k.id) as [string, string, string];
    const { wh, mum } = w.org.locations;
    for (const sku of [s, m, l]) await seedStock(h, sku, wh, 50);
    await norms([mum], styleId, [
      { sizeCode: 'S', minQty: 3, maxQty: 10 },
      { sizeCode: 'M', minQty: 2, maxQty: 8 },
      { sizeCode: 'L', minQty: 2, maxQty: 6 },
    ]);
    // S: on hand 1 + in transit 2 = 3 ≤ min 3 → need 10 − 3 = 7.
    await seedStock(h, s, mum, 1);
    await inTransit(h, s, mum, 2);
    // M: on hand 3 > min 2 → no proposal.
    await seedStock(h, m, mum, 3);
    // L: nothing → need 6.

    const r = await run([mum]);
    expect(r.status).toBe('proposed');
    const bySku = (sku: string) => r.lines.find((x) => x.skuId === sku);
    expect(bySku(s)).toMatchObject({ onHand: 1, inTransit: 2, needQty: 7, proposedQty: 7, salesRank: 1 });
    expect(bySku(s)!.reasonTrace).toMatchObject({ position: 3, min: 3, max: 10, need: 7, shortage: false });
    expect(bySku(m)).toBeUndefined();
    expect(bySku(l)).toMatchObject({ onHand: 0, inTransit: 0, needQty: 6, proposedQty: 6 });

    // Merchandiser edits, then approves: one approved replenishment transfer for the store.
    await h
      .http()
      .patch(`${api}/replenishment-runs/${r.id}/lines`)
      .set(w.merch.auth)
      .send({ lines: [{ lineId: bySku(l)!.id, approvedQty: 4 }] })
      .expect(200);
    await h
      .http()
      .patch(`${api}/replenishment-runs/${r.id}/lines`)
      .set(w.merch.auth)
      .send({ lines: [{ lineId: bySku(l)!.id, approvedQty: 51 }] })
      .expect(422);
    await h.http().post(`${api}/replenishment-runs/${r.id}/approve`).set(mumManager.auth).expect(403);
    const ok = await h.http().post(`${api}/replenishment-runs/${r.id}/approve`).set(w.merch.auth).expect(200);
    expect(ok.body.status).toBe('converted');
    expect(ok.body.transfers).toHaveLength(1);
    const t = await h
      .http()
      .get(`/api/v1/admin/inv/transfers/${ok.body.transfers[0].transferId}`)
      .set(w.merch.auth)
      .expect(200);
    expect(t.body).toMatchObject({
      transferType: 'replenishment',
      status: 'approved',
      toLocationId: mum,
      fromLocationId: wh,
    });
    const qty = Object.fromEntries(
      t.body.lines.map((x: { skuId: string; qtyRequested: number }) => [x.skuId, x.qtyRequested]),
    );
    expect(qty).toEqual({ [s]: 7, [l]: 4 });

    // The approved transfer counts as in transit for the next run: S is now 1 + 2 + 7 = 10 > min → nothing.
    const next = await run([mum]);
    expect(next.lines.find((x) => x.skuId === s)).toBeUndefined();
    // L: 0 + 4 pending = 4 > min 2 → nothing.
    expect(next.lines.find((x) => x.skuId === l)).toBeUndefined();

    const summary = await h
      .http()
      .get(`${api}/replenishment-runs/${r.id}/summary`)
      .set(w.merch.auth)
      .expect(200);
    expect(summary.body.stores[0]).toMatchObject({ need: 13, proposed: 13, approved: 11 });
    expect(await onHand(h, s, wh)).toMatchObject({ available: 50 });
  });

  it('AC-43 in a shortage, the best-selling store is filled first', async () => {
    const { styleId, skus } = await newSkus(h, w);
    const sku = skus[0]!.id;
    const { wh, mum, del } = w.org.locations;
    const stores = [mum, del, w.blr];
    await norms(stores, styleId, [{ sizeCode: 'S', minQty: 2, maxQty: 5 }]);
    await seedStock(h, sku, wh, 8);
    // Sales in the window: Delhi 10, Mumbai 3, Bengaluru 0 (plus an old Bengaluru sale outside the 28-day window).
    const old = new Date(Date.now() - 60 * 86400_000).toISOString().slice(0, 10);
    const imp = await h
      .http()
      .post(`${api}/sales-history`)
      .set(w.merch.auth)
      .send({
        sourceType: 'test.import',
        rows: [
          { locationId: del, skuId: sku, businessDate: today(), qty: 10, sourceRef: uuidv7() },
          { locationId: mum, skuId: sku, businessDate: today(), qty: 3, sourceRef: uuidv7() },
          { locationId: w.blr, skuId: sku, businessDate: old, qty: 50, sourceRef: uuidv7() },
        ],
      })
      .expect(200);
    expect(imp.body.recorded).toBe(3);

    const r = await run(stores);
    const at = (loc: string) => r.lines.find((x) => x.locationId === loc && x.skuId === sku)!;
    expect(at(del)).toMatchObject({ needQty: 5, salesRank: 1, unitsSoldWindow: 10, proposedQty: 5 });
    expect(at(mum)).toMatchObject({ needQty: 5, salesRank: 2, unitsSoldWindow: 3, proposedQty: 3 });
    expect(at(w.blr)).toMatchObject({ needQty: 5, salesRank: 3, unitsSoldWindow: 0, proposedQty: 0 });
    expect(at(del).reasonTrace).toMatchObject({ shortage: true, warehouseFree: 8, totalNeedForSku: 15 });
    // Never more than the warehouse holds.
    expect(r.lines.filter((x) => x.skuId === sku).reduce((s, x) => s + x.proposedQty, 0)).toBe(8);

    // Moving stock to Bengaluru over the limit is refused.
    await h
      .http()
      .patch(`${api}/replenishment-runs/${r.id}/lines`)
      .set(w.merch.auth)
      .send({ lines: [{ lineId: at(w.blr).id, approvedQty: 1 }] })
      .expect(422);
    const shortOnly = await h
      .http()
      .get(`${api}/replenishment-runs/${r.id}?shortageOnly=true`)
      .set(w.merch.auth)
      .expect(200);
    expect(shortOnly.body.lines).toHaveLength(3);

    const ok = await h.http().post(`${api}/replenishment-runs/${r.id}/approve`).set(w.merch.auth).expect(200);
    // Bengaluru got nothing, so only two transfers.
    expect(
      ok.body.transfers.map((t: { locationId: string; units: number }) => [t.locationId, t.units]).sort(),
    ).toEqual(
      [
        [del, 5],
        [mum, 3],
      ].sort(),
    );
    // The stock is now committed to transfers: a new run has nothing left for Bengaluru.
    const next = await run(stores);
    expect(next.lines.find((x) => x.locationId === w.blr && x.skuId === sku)).toMatchObject({
      proposedQty: 0,
    });
  });

  it('a newer run supersedes an unapproved one; discard and below-min report', async () => {
    const { styleId, skus } = await newSkus(h, w);
    const sku = skus[1]!.id;
    await norms([w.org.locations.del], styleId, [{ sizeCode: 'M', minQty: 1, maxQty: 4 }]);
    await seedStock(h, sku, w.org.locations.wh, 10);
    const a = await run([w.org.locations.del]);
    const b = await run([w.org.locations.del]);
    const first = await h.http().get(`${api}/replenishment-runs/${a.id}`).set(w.merch.auth).expect(200);
    expect(first.body.status).toBe('discarded');
    const below = await h
      .http()
      .get(`${api}/reports/below-min?locationId=${w.org.locations.del}`)
      .set(w.merch.auth)
      .expect(200);
    expect(
      below.body.lines.some((x: { skuId: string; need: number }) => x.skuId === sku && x.need === 4),
    ).toBe(true);
    const d = await h
      .http()
      .post(`${api}/replenishment-runs/${b.id}/discard`)
      .set(w.merch.auth)
      .send({ note: 'not now' })
      .expect(200);
    expect(d.body.status).toBe('discarded');
    await h.http().post(`${api}/replenishment-runs/${b.id}/approve`).set(w.merch.auth).expect(409);
  });

  it('the scheduled job runs on the configured days for every supplying warehouse', async () => {
    const { styleId, skus } = await newSkus(h, w);
    await norms([w.blr], styleId, [{ sizeCode: 'L', minQty: 1, maxQty: 3 }]);
    await seedStock(h, skus[2]!.id, w.org.locations.wh, 5);
    const saved = await h.db.one<{ value: unknown }>(`SELECT value FROM rpl.setting WHERE key = 'run_days'`);
    try {
      await h.db.query(`UPDATE rpl.setting SET value = '[]' WHERE key = 'run_days'`);
      expect(await h.runJob('rpl.replenishment_run')).toMatchObject({ skipped: expect.any(String) });
      await h.db.query(
        `UPDATE rpl.setting SET value = '["Sun","Mon","Tue","Wed","Thu","Fri","Sat"]' WHERE key = 'run_days'`,
      );
      const res = await h.runJob('rpl.replenishment_run');
      expect((res.runs as string[]).length).toBeGreaterThanOrEqual(1);
    } finally {
      await h.db.query(`UPDATE rpl.setting SET value = $1 WHERE key = 'run_days'`, [
        JSON.stringify(saved!.value),
      ]);
    }
    const runs = await h.db.query<{ id: string; trigger: string }>(
      `SELECT r.id, r.trigger FROM rpl.replenishment_run r JOIN rpl.replenishment_line l ON l.run_id = r.id
       WHERE l.sku_id = $1 AND l.location_id = $2`,
      [skus[2]!.id, w.blr],
    );
    expect(runs.some((x) => x.trigger === 'scheduled')).toBe(true);
  });

  it('records sales from POS events for best-seller ranking', async () => {
    const { skus } = await newSkus(h, w);
    const saleId = uuidv7();
    const payload = {
      locationId: w.org.locations.mum,
      businessDate: today(),
      lines: [
        { skuId: skus[0]!.id, qty: 2 },
        { skuId: skus[0]!.id, qty: 1 },
      ],
    };
    await RequestContext.asSystem(() =>
      h.app.get(OutboxService).publish('pos.sale.completed', 'pos.sale', saleId, payload),
    );
    await h.drainEvents();
    const rows = await h.db.query<{ qty: number }>(
      `SELECT qty FROM rpl.sales_history WHERE source_ref = $1`,
      [saleId],
    );
    expect(rows.map((r) => r.qty)).toEqual([3]);
  });
});

describe('opening allocation', () => {
  it('turns a size-curve / grid plan for a new store into an approved opening-allocation transfer', async () => {
    const { styleId } = await newSkus(h, w);
    const style = await h.http().get(`/api/v1/admin/pim/styles/${styleId}`).set(w.merch.auth).expect(200);
    const colourId = style.body.colours[0].id as string;
    const sku = (size: string) =>
      style.body.skus.find((k: { sizeCode: string }) => k.sizeCode === size).id as string;
    for (const size of ['S', 'M', 'L']) await seedStock(h, sku(size), w.org.locations.wh, 20);

    const plan = await h
      .http()
      .post(`${api}/allocation-plans`)
      .set(w.merch.auth)
      .send({
        locationId: w.blr,
        demandBasisNote: 'Bengaluru expected demand',
        curves: [
          {
            styleColourId: colourId,
            totalUnits: 10,
            curve: [
              { sizeCode: 'S', pct: 20 },
              { sizeCode: 'M', pct: 50 },
              { sizeCode: 'L', pct: 30 },
            ],
          },
        ],
        grids: [{ styleColourId: colourId, sizes: [{ sizeCode: 'S', qty: 1 }] }],
      })
      .expect(201);
    expect(plan.body.status).toBe('draft');
    expect(plan.body.sourceLocationId).toBe(w.org.locations.wh);
    expect(plan.body.totalQty).toBe(11);
    const q = Object.fromEntries(
      plan.body.lines.map((l: { skuId: string; qty: number }) => [l.skuId, l.qty]),
    );
    expect(q).toEqual({ [sku('S')]: 3, [sku('M')]: 5, [sku('L')]: 3 });

    // More than the warehouse holds cannot be approved.
    await h
      .http()
      .put(`${api}/allocation-plans/${plan.body.id}/lines`)
      .set(w.merch.auth)
      .send({ lines: [{ skuId: sku('S'), qty: 25 }] })
      .expect(200);
    await h.http().post(`${api}/allocation-plans/${plan.body.id}/approve`).set(w.merch.auth).expect(422);
    await h
      .http()
      .put(`${api}/allocation-plans/${plan.body.id}/lines`)
      .set(w.merch.auth)
      .send({
        lines: [{ skuId: sku('S'), qty: 4 }],
        grids: [{ styleColourId: colourId, sizes: [{ sizeCode: 'M', qty: 6 }] }],
      })
      .expect(200);

    const ok = await h
      .http()
      .post(`${api}/allocation-plans/${plan.body.id}/approve`)
      .set(w.merch.auth)
      .expect(200);
    expect(ok.body.status).toBe('converted');
    const t = await h
      .http()
      .get(`/api/v1/admin/inv/transfers/${ok.body.transferId}`)
      .set(w.merch.auth)
      .expect(200);
    expect(t.body).toMatchObject({
      transferType: 'opening_allocation',
      status: 'approved',
      toLocationId: w.blr,
    });
    expect(t.body.lines).toHaveLength(2);
    await h
      .http()
      .put(`${api}/allocation-plans/${plan.body.id}/lines`)
      .set(w.merch.auth)
      .send({ lines: [{ skuId: sku('S'), qty: 1 }] })
      .expect(409);
  });
});

describe('similar items', () => {
  it('suggests curated similar styles first, then same category and size, only with stock', async () => {
    const a = await newSkus(h, w);
    const b = await newSkus(h, w);
    const c = await newSkus(h, w);
    const empty = await newSkus(h, w);
    await h
      .http()
      .post(`/api/v1/admin/pim/styles/${a.styleId}/similar`)
      .set(w.merch.auth)
      .send({ styleIds: [b.styleId] })
      .expect(200);
    const sizeM = (x: { skus: { id: string }[] }) => x.skus[1]!.id;
    await seedStock(h, sizeM(b), w.org.locations.wh, 2);
    await seedStock(h, sizeM(c), w.org.locations.mum, 4);
    const res = await h
      .http()
      .get(`${api}/similar-items?sku=${sizeM(a)}&location=${w.org.locations.mum}&limit=50`)
      .set(mumManager.auth)
      .expect(200);
    expect(res.body.sku.freeInGroup).toBe(0);
    const ids = res.body.suggestions.map((s: { skuId: string }) => s.skuId);
    expect(res.body.suggestions[0]).toMatchObject({
      skuId: sizeM(b),
      basis: 'curated',
      freeInGroup: 2,
      freeAtLocation: 0,
    });
    expect(ids).toContain(sizeM(c));
    expect(res.body.suggestions.find((s: { skuId: string }) => s.skuId === sizeM(c))).toMatchObject({
      basis: 'category_size',
      freeAtLocation: 4,
      sizeCode: 'M',
    });
    expect(ids).not.toContain(sizeM(empty));
  });
});
