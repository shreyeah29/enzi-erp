import { uuidv7 } from '@enzi/domain-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StockService } from '../src/modules/inv/index.js';
import { Harness } from './support/harness.js';
import { type InvWorld, invWorld, newCategory, newSkus, onHand, seedStock } from './support/inv.js';

const h = new Harness();
let w: InvWorld;
let ho: Awaited<ReturnType<Harness['user']>>;
let ho2: Awaited<ReturnType<Harness['user']>>;
let whOp: Awaited<ReturnType<Harness['user']>>;
let mumManager: Awaited<ReturnType<Harness['user']>>;
let mumStaff: Awaited<ReturnType<Harness['user']>>;
const stock = () => h.app.get(StockService);

const events = (type: string, aggregateId: string) =>
  h.db.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM intg.outbox_event WHERE event_type = $1 AND aggregate_id = $2`,
    [type, aggregateId],
  );

beforeAll(async () => {
  await h.start();
  w = await invWorld(h);
  ho = await h.user([{ role: 'HO_INVENTORY_CONTROLLER' }]);
  ho2 = await h.user([{ role: 'HO_INVENTORY_CONTROLLER' }]);
  whOp = await h.user([{ role: 'WAREHOUSE_OPERATOR', scopeType: 'location', scopeId: w.org.locations.wh }]);
  mumManager = await h.user([{ role: 'STORE_MANAGER', scopeType: 'location', scopeId: w.org.locations.mum }]);
  mumStaff = await h.user([{ role: 'STORE_STAFF', scopeType: 'location', scopeId: w.org.locations.mum }]);
});
afterAll(() => h.stop());

describe('stock ledger', () => {
  it('posts movements, keeps balances and weighted-average cost, refuses negatives', async () => {
    const { skus } = await newSkus(h, w);
    const sku = skus[0]!.id;
    const wh = w.org.locations.wh;
    await seedStock(h, sku, wh, 10, '100');
    const m2 = await seedStock(h, sku, wh, 10, '200');
    expect(m2.qtyOnHand).toBe('20');
    const out = await stock().post({
      movementType: 'online_dispatch',
      skuId: sku,
      locationId: wh,
      stockStatus: 'available',
      qty: -5,
      sourceType: 'test.sale',
      sourceId: uuidv7(),
    });
    expect(out.unitCost).toBe('150.0000');
    expect(out.value).toBe('-750.0000');
    expect((await onHand(h, sku, wh)).available).toBe(15);
    await expect(
      stock().post({
        movementType: 'sale',
        skuId: sku,
        locationId: wh,
        stockStatus: 'available',
        qty: -16,
        sourceType: 'test.sale',
        sourceId: uuidv7(),
      }),
    ).rejects.toMatchObject({ code: 'INV_NEGATIVE_STOCK' });
    // The ledger is append-only.
    await expect(h.db.query(`UPDATE inv.stock_movement SET qty = 1 WHERE id = $1`, [out.id])).rejects.toThrow(
      /append-only/,
    );
    expect((await events('inv.stock.changed', out.id)).length).toBe(1);
    const sum = await h.db.one<{ q: string }>(
      `SELECT sum(qty)::int::text AS q FROM inv.stock_movement WHERE sku_id = $1`,
      [sku],
    );
    expect(sum!.q).toBe('15');
  });

  it('AC-01 SG (holds_stock = false) cannot own available stock at an India location, only goods in transit', async () => {
    const { skus } = await newSkus(h, w);
    const sg = w.org.legalEntities.sg;
    await expect(
      stock().post({
        movementType: 'import_receipt',
        skuId: skus[0]!.id,
        locationId: w.org.locations.wh,
        stockStatus: 'available',
        ownerLegalEntityId: sg,
        qty: 5,
        sourceType: 'test',
        sourceId: uuidv7(),
      }),
    ).rejects.toMatchObject({ code: 'INV_OWNER_HOLDS_NO_STOCK', status: 422 });
    // in_transit at the warehouse is still an India location: rejected too.
    await expect(
      stock().post({
        movementType: 'import_in_transit',
        skuId: skus[0]!.id,
        locationId: w.org.locations.wh,
        stockStatus: 'in_transit',
        ownerLegalEntityId: sg,
        qty: 5,
        sourceType: 'test',
        sourceId: uuidv7(),
      }),
    ).rejects.toMatchObject({ code: 'INV_OWNER_HOLDS_NO_STOCK' });
    const ok = await stock().post({
      movementType: 'import_in_transit',
      skuId: skus[0]!.id,
      locationId: w.inTransitLocationId,
      stockStatus: 'in_transit',
      ownerLegalEntityId: sg,
      qty: 5,
      unitCost: '12.5',
      sourceType: 'test',
      sourceId: uuidv7(),
    });
    expect(ok.ownerLegalEntityId).toBe(sg);
    expect(ok.currency).toBe('SGD');
  });

  it('reserves, blocks moving reserved stock, releases and consumes', async () => {
    const { skus } = await newSkus(h, w);
    const sku = skus[0]!.id;
    const wh = w.org.locations.wh;
    await seedStock(h, sku, wh, 5);
    const lineId = uuidv7();
    await stock().reserve({
      skuId: sku,
      locationId: wh,
      qty: 4,
      sourceType: 'online_order_line',
      sourceId: lineId,
    });
    expect((await onHand(h, sku, wh)).free).toBe(1);
    await expect(
      stock().reserve({
        skuId: sku,
        locationId: wh,
        qty: 2,
        sourceType: 'online_order_line',
        sourceId: uuidv7(),
      }),
    ).rejects.toMatchObject({ code: 'INV_INSUFFICIENT_STOCK' });
    await expect(
      stock().post({
        movementType: 'sale',
        skuId: sku,
        locationId: wh,
        stockStatus: 'available',
        qty: -2,
        sourceType: 'test',
        sourceId: uuidv7(),
      }),
    ).rejects.toMatchObject({ code: 'INV_STOCK_RESERVED' });
    const moved = await stock().consume(
      { sourceType: 'online_order_line', sourceId: lineId },
      { movementType: 'online_dispatch', sourceType: 'om.fulfilment', sourceId: uuidv7(), qty: 3 },
    );
    expect(moved.reduce((s, m) => s + Number(m.qty), 0)).toBe(-3);
    const after = await onHand(h, sku, wh);
    expect(after).toMatchObject({ available: 2, reserved: 0, free: 2 });
    const r2 = (await stock().reserve({
      skuId: sku,
      locationId: wh,
      qty: 2,
      sourceType: 'online_order_line',
      sourceId: uuidv7(),
      expiresAt: new Date(Date.now() - 1000),
    })) as { id: string };
    await h.runJob('inv.reservation_expiry');
    expect((await stock().getReservation(r2.id)).status).toBe('expired');
    expect((await onHand(h, sku, wh)).free).toBe(2);
  });
});

describe('W6 transfers', () => {
  it('AC-31 request → approve → pick → dispatch (in transit) → scan receipt with a difference → exception → resolve', async () => {
    const { skus } = await newSkus(h, w);
    const [a, b] = [skus[0]!, skus[1]!];
    const { wh, mum } = w.org.locations;
    await seedStock(h, a.id, wh, 10);
    await seedStock(h, b.id, wh, 10);
    const created = await h
      .http()
      .post('/api/v1/admin/inv/transfers')
      .set(w.merch.auth)
      .send({
        fromLocationId: wh,
        toLocationId: mum,
        transferType: 'replenishment',
        lines: [
          { skuId: a.id, qty: 4 },
          { skuId: b.id, qty: 3 },
        ],
      })
      .expect(201);
    const id = created.body.id as string;
    expect(created.body.transferNo).toMatch(/^TRF-\d{6}$/);
    expect(created.body.status).toBe('draft');
    // A store user cannot dispatch from the warehouse.
    await h.http().post(`/api/v1/admin/inv/transfers/${id}/approve`).set(w.merch.auth).expect(200);
    await h.http().post(`/api/v1/admin/inv/transfers/${id}/pick`).set(mumStaff.auth).expect(403);
    await h.http().post(`/api/v1/admin/inv/transfers/${id}/pick`).set(whOp.auth).expect(200);
    expect((await onHand(h, a.id, wh)).reserved).toBe(4);
    const disp = await h
      .http()
      .post(`/api/v1/admin/inv/transfers/${id}/dispatch`)
      .set(whOp.auth)
      .send({})
      .expect(200);
    expect(disp.body.status).toBe('dispatched');
    expect(await onHand(h, a.id, wh)).toMatchObject({ available: 6, reserved: 0 });
    expect((await onHand(h, a.id, mum)).inTransit).toBe(4);
    expect((await events('inv.transfer.dispatched', id)).length).toBe(1);

    // Store staff scans: 4 × A by barcode, 2 × B (one short).
    const scans = [
      ...Array.from({ length: 4 }, () => ({ barcode: a.primaryBarcode })),
      { skuId: b.id, qty: 2 },
    ];
    const rec = await h
      .http()
      .post(`/api/v1/admin/inv/transfers/${id}/receive`)
      .set(mumStaff.auth)
      .send({ scans })
      .expect(200);
    expect(rec.body.status).toBe('received_with_variance');
    const lineB = rec.body.lines.find((l: { skuId: string }) => l.skuId === b.id);
    expect(lineB.qtyVariance).toBe(-1);
    expect(await onHand(h, a.id, mum)).toMatchObject({ available: 4, inTransit: 0 });
    expect(await onHand(h, b.id, mum)).toMatchObject({ available: 2, inTransit: 1 });
    const ex = await h.db.one<{ exception_type: string; status: string; owner_user_id: string }>(
      `SELECT * FROM ctl.exception WHERE source_type = 'inv.transfer_order' AND source_id = $1`,
      [id],
    );
    expect(ex).toMatchObject({ exception_type: 'stock_difference', status: 'open' });
    const recEvt = await events('inv.transfer.received', id);
    expect(recEvt[0]!.payload.hasVariance).toBe(true);

    // Store staff cannot resolve; HO writes the shortage off.
    await h
      .http()
      .post(`/api/v1/admin/inv/transfers/${id}/resolve-variance`)
      .set(mumStaff.auth)
      .send({ reasonCode: 'TRANSIT_LOSS', note: 'Carton damaged' })
      .expect(403);
    const res = await h
      .http()
      .post(`/api/v1/admin/inv/transfers/${id}/resolve-variance`)
      .set(ho.auth)
      .send({ reasonCode: 'TRANSIT_LOSS', note: 'Carton damaged' })
      .expect(200);
    expect(res.body.status).toBe('closed');
    expect((await onHand(h, b.id, mum)).inTransit).toBe(0);
    const ex2 = await h.db.one<{ status: string }>(
      `SELECT status FROM ctl.exception WHERE source_type = 'inv.transfer_order' AND source_id = $1`,
      [id],
    );
    expect(ex2!.status).toBe('resolved');
  });

  it('a clean receipt is received and can be closed', async () => {
    const { skus } = await newSkus(h, w);
    const { wh, del } = w.org.locations;
    await seedStock(h, skus[0]!.id, wh, 2);
    const t = await h
      .http()
      .post('/api/v1/admin/inv/transfers')
      .set(w.merch.auth)
      .send({
        fromLocationId: wh,
        toLocationId: del,
        transferType: 'replenishment',
        lines: [{ skuId: skus[0]!.id, qty: 2 }],
      })
      .expect(201);
    const id = t.body.id;
    await h.http().post(`/api/v1/admin/inv/transfers/${id}/approve`).set(w.merch.auth).expect(200);
    await h.http().post(`/api/v1/admin/inv/transfers/${id}/pick`).set(whOp.auth).expect(200);
    await h.http().post(`/api/v1/admin/inv/transfers/${id}/dispatch`).set(whOp.auth).send({}).expect(200);
    const delStaff = await h.user([{ role: 'STORE_STAFF', scopeType: 'location', scopeId: del }]);
    // A Mumbai user cannot receive a Delhi transfer.
    await h
      .http()
      .post(`/api/v1/admin/inv/transfers/${id}/receive`)
      .set(mumStaff.auth)
      .send({ scans: [{ skuId: skus[0]!.id, qty: 2 }] })
      .expect(403);
    const r = await h
      .http()
      .post(`/api/v1/admin/inv/transfers/${id}/receive`)
      .set(delStaff.auth)
      .send({ scans: [{ skuId: skus[0]!.id, qty: 2 }] })
      .expect(200);
    expect(r.body.status).toBe('received');
    await h.http().post(`/api/v1/admin/inv/transfers/${id}/close`).set(delStaff.auth).expect(200);
  });
});

describe('adjustments', () => {
  it('AC-24 a store user can request but never post an adjustment; HO approval posts it', async () => {
    const { skus } = await newSkus(h, w);
    const sku = skus[0]!.id;
    const mum = w.org.locations.mum;
    await seedStock(h, sku, mum, 5);
    const req = await h
      .http()
      .post('/api/v1/admin/inv/adjustments')
      .set(mumManager.auth)
      .send({
        locationId: mum,
        reasonCode: 'DAMAGED',
        note: 'Stain on two units',
        lines: [{ skuId: sku, qtyDelta: '-2' }],
      })
      .expect(201);
    const id = req.body.id as string;
    expect(req.body.status).toBe('requested');
    expect(req.body.approvalRequestId).toBeTruthy();
    // Store users cannot approve or post, by any route.
    await h
      .http()
      .post(`/api/v1/admin/inv/adjustments/${id}/approve`)
      .set(mumManager.auth)
      .send({})
      .expect(403);
    await h.http().post(`/api/v1/admin/inv/adjustments/${id}/post`).set(mumManager.auth).expect(403);
    await h.http().post(`/api/v1/admin/inv/adjustments/${id}/post`).set(mumStaff.auth).expect(403);
    await h
      .http()
      .post(`/api/v1/admin/approvals/${req.body.approvalRequestId}/decision`)
      .set(mumManager.auth)
      .send({ decision: 'approve' })
      .expect(403);
    // A store user cannot request outside their own store.
    await h
      .http()
      .post('/api/v1/admin/inv/adjustments')
      .set(mumManager.auth)
      .send({ locationId: w.org.locations.del, reasonCode: 'FOUND', lines: [{ skuId: sku, qtyDelta: '1' }] })
      .expect(403);
    expect((await onHand(h, sku, mum)).available).toBe(5);
    const ok = await h
      .http()
      .post(`/api/v1/admin/inv/adjustments/${id}/approve`)
      .set(ho.auth)
      .send({})
      .expect(200);
    expect(ok.body.status).toBe('posted');
    expect((await onHand(h, sku, mum)).available).toBe(3);
    const evt = await events('inv.adjustment.posted', id);
    expect(evt[0]!.payload.value).toBe('-800.0000');
    const mv = await h.db.query<{ movement_type: string }>(
      `SELECT movement_type FROM inv.stock_movement WHERE source_id = $1`,
      [id],
    );
    expect(mv.map((m) => m.movement_type)).toEqual(['adjustment_loss']);
  });

  it('AC-24 an HO requester cannot approve their own adjustment (maker-checker)', async () => {
    const { skus } = await newSkus(h, w);
    const req = await h
      .http()
      .post('/api/v1/admin/inv/adjustments')
      .set(ho.auth)
      .send({
        locationId: w.org.locations.wh,
        reasonCode: 'FOUND',
        lines: [{ skuId: skus[0]!.id, qtyDelta: '1' }],
      })
      .expect(201);
    await h
      .http()
      .post(`/api/v1/admin/inv/adjustments/${req.body.id}/approve`)
      .set(ho.auth)
      .send({})
      .expect(403);
    const ok = await h
      .http()
      .post(`/api/v1/admin/inv/adjustments/${req.body.id}/approve`)
      .set(ho2.auth)
      .send({})
      .expect(200);
    expect(ok.body.status).toBe('posted');
  });
});

describe('counts', () => {
  it('AC-25 weekly section and quarterly full counts can be planned', async () => {
    const mum = w.org.locations.mum;
    const weekly = await h
      .http()
      .post('/api/v1/admin/inv/count-plans')
      .set(ho.auth)
      .send({
        locationId: mum,
        countType: 'section_weekly',
        scope: { categoryIds: [w.ref.categoryId] },
        scheduledOn: '2026-12-07',
      })
      .expect(201);
    expect(weekly.body).toMatchObject({ status: 'planned', countType: 'section_weekly' });
    expect(weekly.body.countNo).toMatch(/^CNT-\d{6}$/);
    const full = await h
      .http()
      .post('/api/v1/admin/inv/count-plans')
      .set(ho.auth)
      .send({ locationId: mum, countType: 'full_quarterly', scheduledOn: '2026-12-31' })
      .expect(201);
    expect(full.body.countType).toBe('full_quarterly');
    // A section count needs a section; a store user cannot plan counts.
    await h
      .http()
      .post('/api/v1/admin/inv/count-plans')
      .set(ho.auth)
      .send({ locationId: mum, countType: 'section_weekly', scheduledOn: '2026-12-07' })
      .expect(400);
    await h
      .http()
      .post('/api/v1/admin/inv/count-plans')
      .set(mumManager.auth)
      .send({ locationId: mum, countType: 'full_quarterly', scheduledOn: '2026-12-31' })
      .expect(403);
  });

  it('AC-25 blind count, sales during the count, HO review raises an exception, posting needs approval by a non-counter', async () => {
    const section = await newCategory(h, w);
    const { skus } = await newSkus(h, w, section);
    const [a, b] = [skus[0]!, skus[1]!];
    const mum = w.org.locations.mum;
    await seedStock(h, a.id, mum, 10);
    await seedStock(h, b.id, mum, 4);
    const plan = await h
      .http()
      .post('/api/v1/admin/inv/count-plans')
      .set(ho.auth)
      .send({
        locationId: mum,
        countType: 'section_weekly',
        scope: { categoryIds: [section] },
        scheduledOn: '2026-12-04',
      })
      .expect(201);
    const id = plan.body.id as string;
    await h.http().post(`/api/v1/admin/inv/count-plans/${id}/start`).set(ho.auth).expect(200);
    // Blind: counters do not see the snapshot.
    const lines = await h
      .http()
      .get(`/api/v1/admin/inv/count-plans/${id}/lines`)
      .set(mumStaff.auth)
      .expect(200);
    const la = lines.body.find((l: { skuId: string }) => l.skuId === a.id);
    expect(la).toBeTruthy();
    expect(la.snapshotQty).toBeUndefined();
    // A sale happens during the count (sales are not blocked).
    await stock().post({
      movementType: 'sale',
      skuId: a.id,
      locationId: mum,
      stockStatus: 'available',
      qty: -1,
      sourceType: 'pos.sale',
      sourceId: uuidv7(),
    });
    // Counted after the sale: 9 of A (no variance), 3 of B (one missing).
    await h
      .http()
      .put(`/api/v1/admin/inv/count-plans/${id}/lines`)
      .set(mumStaff.auth)
      .send({ lines: [{ skuId: a.id, countedQty: 9 }] })
      .expect(200);
    await h
      .http()
      .post(`/api/v1/admin/inv/count-plans/${id}/submit-counts`)
      .set(mumStaff.auth)
      .send({})
      .expect(422);
    const sub = await h
      .http()
      .post(`/api/v1/admin/inv/count-plans/${id}/submit-counts`)
      .set(mumStaff.auth)
      .send({ lines: [{ barcode: b.primaryBarcode, countedQty: 3 }] })
      .expect(200);
    expect(sub.body.status).toBe('counted');
    // Store staff cannot review or post.
    await h.http().post(`/api/v1/admin/inv/count-plans/${id}/review`).set(mumStaff.auth).send({}).expect(403);
    const rev = await h
      .http()
      .post(`/api/v1/admin/inv/count-plans/${id}/review`)
      .set(ho.auth)
      .send({})
      .expect(200);
    expect(rev.body.status).toBe('reviewed');
    expect(rev.body.summary).toMatchObject({ withVariance: 1, netVariance: -1 });
    const ex = await h.db.one<{ exception_type: string }>(
      `SELECT exception_type FROM ctl.exception WHERE source_type = 'inv.count_plan' AND source_id = $1`,
      [id],
    );
    expect(ex!.exception_type).toBe('stock_difference');
    await h.http().post(`/api/v1/admin/inv/count-plans/${id}/post`).set(mumManager.auth).expect(403);
    const posting = await h.http().post(`/api/v1/admin/inv/count-plans/${id}/post`).set(ho.auth).expect(200);
    expect(posting.body.status).toBe('reviewed');
    const reqId = posting.body.approvalRequestId as string;
    // The requester and the counters cannot approve; another HO controller can.
    await h
      .http()
      .post(`/api/v1/admin/approvals/${reqId}/decision`)
      .set(ho.auth)
      .send({ decision: 'approve' })
      .expect(403);
    await h
      .http()
      .post(`/api/v1/admin/approvals/${reqId}/decision`)
      .set(mumStaff.auth)
      .send({ decision: 'approve' })
      .expect(403);
    await h
      .http()
      .post(`/api/v1/admin/approvals/${reqId}/decision`)
      .set(ho2.auth)
      .send({ decision: 'approve' })
      .expect(200);
    const done = await h.http().get(`/api/v1/admin/inv/count-plans/${id}`).set(ho.auth).expect(200);
    expect(done.body.status).toBe('posted');
    expect((await onHand(h, a.id, mum)).available).toBe(9);
    expect((await onHand(h, b.id, mum)).available).toBe(3);
    const evt = await events('inv.count.posted', id);
    expect(evt[0]!.payload.value).toBe('-400.0000');
  });

  it('AC-25 a counter cannot submit their own count variances for posting (§11.4)', async () => {
    const { skus } = await newSkus(h, w);
    const wh = w.org.locations.wh;
    const bin = await h
      .http()
      .post('/api/v1/admin/inv/bins')
      .set(ho.auth)
      .send({ locationId: wh, code: `C-${uuidv7().slice(-8).toUpperCase()}`, binType: 'pick' })
      .expect(201);
    await stock().post({
      movementType: 'putaway',
      skuId: skus[0]!.id,
      locationId: wh,
      binId: bin.body.id,
      stockStatus: 'available',
      qty: 3,
      unitCost: '400',
      sourceType: 'test.seed',
      sourceId: uuidv7(),
    });
    const plan = await h
      .http()
      .post('/api/v1/admin/inv/count-plans')
      .set(ho.auth)
      .send({
        locationId: wh,
        countType: 'bin_cycle',
        scope: { binIds: [bin.body.id] },
        scheduledOn: '2026-12-04',
      })
      .expect(201);
    const id = plan.body.id;
    await h.http().post(`/api/v1/admin/inv/count-plans/${id}/start`).set(ho.auth).expect(200);
    // HO counts himself, including a found unit of another SKU in the same bin.
    await h
      .http()
      .post(`/api/v1/admin/inv/count-plans/${id}/submit-counts`)
      .set(ho.auth)
      .send({
        lines: [
          { skuId: skus[0]!.id, binId: bin.body.id, countedQty: 3 },
          { skuId: skus[1]!.id, binId: bin.body.id, countedQty: 1 },
        ],
      })
      .expect(200);
    await h.http().post(`/api/v1/admin/inv/count-plans/${id}/review`).set(ho.auth).send({}).expect(200);
    await h.http().post(`/api/v1/admin/inv/count-plans/${id}/post`).set(ho.auth).expect(403);
  });
});

describe('availability', () => {
  it('AC-30 a cashier sees the stock of a SKU at all stores and the warehouse', async () => {
    const { skus } = await newSkus(h, w);
    const sku = skus[0]!;
    const { wh, mum, del } = w.org.locations;
    await seedStock(h, sku.id, wh, 7);
    await seedStock(h, sku.id, mum, 2);
    await seedStock(h, sku.id, del, 3);
    // Mumbai staff are location-scoped, yet the group enquiry covers every store and the warehouse.
    const r = await h
      .http()
      .get(`/api/v1/admin/inv/stock/group-enquiry?barcode=${sku.primaryBarcode}`)
      .set(mumStaff.auth)
      .expect(200);
    const byLoc = Object.fromEntries(
      r.body.locations.map((l: { locationId: string; available: number }) => [l.locationId, l.available]),
    );
    expect(byLoc[wh]).toBe(7);
    expect(byLoc[mum]).toBe(2);
    expect(byLoc[del]).toBe(3);
    expect(r.body.totalFree).toBe(12);
    // Their ordinary stock list stays limited to their own store.
    const own = await h.http().get(`/api/v1/admin/inv/stock?skuId=${sku.id}`).set(mumStaff.auth).expect(200);
    expect(own.body.map((b: { locationId: string }) => b.locationId)).toEqual([mum]);
  });

  it('AC-34 online availability: 3 available shows 1; 2 or fewer shows 0', async () => {
    const { skus, styleId } = await newSkus(h, w);
    const wh = w.org.locations.wh; // the online-fulfilment location
    await seedStock(h, skus[0]!.id, wh, 3);
    await seedStock(h, skus[1]!.id, wh, 2);
    await seedStock(h, skus[2]!.id, w.org.locations.mum, 50); // store stock does not count online
    const r = await h
      .http()
      .get(`/api/v1/admin/inv/availability/online?skus=${skus.map((s) => s.id).join(',')}`)
      .set(ho.auth)
      .expect(200);
    const av = Object.fromEntries(
      r.body.map((x: { skuId: string; available: number }) => [x.skuId, x.available]),
    );
    expect(av[skus[0]!.id]).toBe(1);
    expect(av[skus[1]!.id]).toBe(0);
    expect(av[skus[2]!.id]).toBe(0);
    // A style-level buffer of 0 overrides the global 2.
    await h
      .http()
      .post('/api/v1/admin/inv/availability-rules')
      .set(ho.auth)
      .send({ scopeType: 'style', scopeId: styleId, onlineBufferQty: 0 })
      .expect(201);
    const after = await stock().availableToSell([skus[1]!.id]);
    expect(after[0]!.available).toBe(2);
  });
});
