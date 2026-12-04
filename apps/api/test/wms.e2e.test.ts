import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExceptionService } from '../src/modules/ctl/index.js';
import { StockService } from '../src/modules/inv/index.js';
import { PoService } from '../src/modules/src/index.js';
import { RequestContext } from '../src/platform/context/request-context.js';
import { Harness, uniq } from './support/harness.js';
import { seedStock } from './support/inv.js';
import { byBin, idem, inTransit, photo, shippedPo, type WmsWorld, wmsWorld } from './support/wms.js';

const h = new Harness();
let w: WmsWorld;
const API = '/api/v1/admin/wms';
const HH = '/api/v1/store/wms';

const events = (type: string, aggregateId: string) =>
  h.db.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM intg.outbox_event WHERE event_type = $1 AND aggregate_id = $2`,
    [type, aggregateId],
  );
const exceptionOf = (discrepancyId: string) =>
  h.db.one<{ id: string; status: string; exception_type: string }>(
    `SELECT id, status, exception_type FROM ctl.exception WHERE source_type = 'wms.receipt_discrepancy' AND source_id = $1`,
    [discrepancyId],
  );

beforeAll(async () => {
  await h.start();
  w = await wmsWorld(h);
});
afterAll(() => h.stop());

async function bin(code: string, binType: 'pick' | 'reserve') {
  const r = await h
    .http()
    .post('/api/v1/admin/inv/bins')
    .set(w.sup.auth)
    .send({ locationId: w.wh, code, binType, zone: 'A', rack: '01', level: '1' })
    .expect(201);
  return r.body.id as string;
}

describe('AC-21 receipt discrepancies', () => {
  it('AC-21 a receipt short by 5 units with photos creates a discrepancy and an exception that stays open until resolved', async () => {
    const { po, shipmentId, barcodeOf } = await shippedPo(h, w, ['50', '20']);
    const [l0, l1] = po.lines;
    await inTransit(h, w, l0!.skuId, 50);
    await inTransit(h, w, l1!.skuId, 20);

    // Logistics opens the receipt against the shipment's PO lines.
    const rc = await h
      .http()
      .post(`${API}/receipts`)
      .set(w.lc.auth)
      .send({
        locationId: w.wh,
        sourceType: 'shipment',
        sourceId: shipmentId,
        inTransitLocationId: w.inTransitLocationId,
        expectedCartons: 3,
        lines: [
          { poLineId: l0!.id, qtyExpected: '50' },
          { poLineId: l1!.id, qtyExpected: '20' },
        ],
      });
    expect(rc.status, JSON.stringify(rc.body)).toBe(201);
    expect(rc.body.status).toBe('open');
    const id = rc.body.id as string;

    // Handheld: scan cartons. 45 of 50 arrive for line 0, 21 of 20 for line 1. Store POSTs need an Idempotency-Key.
    await h
      .http()
      .post(`${HH}/receipts/${id}/scan`)
      .set(w.op.auth)
      .send({ barcode: barcodeOf(l0!.skuId), qty: 25 })
      .expect(400);
    const key = idem();
    const body = { barcode: barcodeOf(l0!.skuId), qty: 25, cartonNo: 'C1' };
    await h.http().post(`${HH}/receipts/${id}/scan`).set(w.op.auth).set(key).send(body).expect(200);
    // A retried scan (same key) replays and does not double count.
    await h.http().post(`${HH}/receipts/${id}/scan`).set(w.op.auth).set(key).send(body).expect(200);
    await h
      .http()
      .post(`${HH}/receipts/${id}/scan`)
      .set(w.op.auth)
      .set(idem())
      .send({ barcode: barcodeOf(l0!.skuId), qty: 20, cartonNo: 'C2' })
      .expect(200);
    const s3 = await h
      .http()
      .post(`${HH}/receipts/${id}/scan`)
      .set(w.op.auth)
      .set(idem())
      .send({ barcode: barcodeOf(l1!.skuId), qty: 21, cartonNo: 'C3' })
      .expect(200);
    expect(s3.body.status).toBe('receiving');
    expect(s3.body.scannedCartons).toBe(3);
    expect(s3.body.lines.map((l: { qtyReceived: string }) => l.qtyReceived)).toEqual(['45.000', '21.000']);

    // The operator may complete clean receipts only; variances need the supervisor.
    const denied = await h.http().post(`${API}/receipts/${id}/complete`).set(w.op.auth).send({});
    expect(denied.status).toBe(403);

    const pic = await photo(h, w.op);
    const done = await h
      .http()
      .post(`${API}/receipts/${id}/complete`)
      .set(w.sup.auth)
      .send({
        note: 'carton 2 light',
        photos: [{ fileId: pic, lineId: rc.body.lines[0].id, caption: 'open carton' }],
      });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.status).toBe('completed_with_variance');
    const short = done.body.discrepancies.find(
      (d: { discrepancyType: string }) => d.discrepancyType === 'short',
    );
    const excess = done.body.discrepancies.find(
      (d: { discrepancyType: string }) => d.discrepancyType === 'excess',
    );
    expect(short.qty).toBe('5.000');
    expect(short.status).toBe('open');
    expect(short.photos).toHaveLength(1);
    expect(excess.qty).toBe('1.000');

    // Stock: received goods sit in quarantine; the 5 missing units stay in transit.
    const st = h.app.get(StockService);
    expect((await st.onHand(l0!.skuId, w.wh)).quarantine).toBe(45);
    expect((await st.onHand(l1!.skuId, w.wh)).quarantine).toBe(21);
    expect((await st.onHand(l0!.skuId, w.inTransitLocationId)).inTransit).toBe(5);
    expect((await byBin(h, l0!.skuId, w.wh))['QUARANTINE:quarantine']).toBe(45);
    // SRC received quantities (capped at shipped).
    expect((await h.app.get(PoService).releasedQty(l0!.id)).qtyReceived).toBe('45.000');
    expect((await h.app.get(PoService).releasedQty(l1!.id)).qtyReceived).toBe('20.000');
    const ev = await events('wms.receipt.completed', id);
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload.withVariance).toBe(true);
    expect(await events('wms.discrepancy.raised', short.id)).toHaveLength(1);

    // The exception is open and stays open (event processing and escalation do not close it).
    const ex = await exceptionOf(short.id);
    expect(ex).toMatchObject({ status: 'open', exception_type: 'stock_difference' });
    await h.drainEvents();
    expect((await exceptionOf(short.id))!.status).toBe('open');
    const open = await h
      .http()
      .get(`${API}/discrepancies?status=open&receiptId=${id}`)
      .set(w.ho.auth)
      .expect(200);
    expect(open.body).toHaveLength(2);

    // It cannot be resolved without a resolution; the operator may not resolve at all.
    await h.http().post(`${API}/discrepancies/${short.id}/resolve`).set(w.ho.auth).send({}).expect(400);
    await h
      .http()
      .post(`${API}/discrepancies/${short.id}/resolve`)
      .set(w.op.auth)
      .send({ reasonCode: 'SUPPLIER', note: 'x' })
      .expect(403);
    const res = await h
      .http()
      .post(`${API}/discrepancies/${short.id}/resolve`)
      .set(w.ho.auth)
      .send({ reasonCode: 'SUPPLIER', note: 'Debit note to the factory for 5 units' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('resolved');
    expect((await exceptionOf(short.id))!.status).toBe('resolved');

    // Resolving the other exception in CTL closes its discrepancy too.
    await RequestContext.asSystem(() =>
      h.app
        .get(ExceptionService)
        .resolveForSource(
          'stock_difference',
          'wms.receipt_discrepancy',
          excess.id,
          'ACCEPTED',
          'Keep the extra unit',
        ),
    );
    await h.drainEvents();
    const after = await h.http().get(`${API}/discrepancies/${excess.id}`).set(w.ho.auth).expect(200);
    expect(after.body.status).toBe('resolved');
  });

  it('AC-21 a damaged unit becomes a damaged-stock discrepancy; a clean receipt raises nothing', async () => {
    const { po, shipmentId, barcodeOf } = await shippedPo(h, w, ['10', '10']);
    const [l0, l1] = po.lines;
    const rc = await h
      .http()
      .post(`${API}/receipts`)
      .set(w.lc.auth)
      .send({
        locationId: w.wh,
        sourceType: 'shipment',
        sourceId: shipmentId,
        lines: [
          { poLineId: l0!.id, qtyExpected: '10', unitCost: '480' },
          { poLineId: l1!.id, qtyExpected: '10', unitCost: '480' },
        ],
      })
      .expect(201);
    const id = rc.body.id as string;
    for (const [sku, qty, damaged] of [
      [l0!.skuId, 9, false],
      [l0!.skuId, 1, true],
      [l1!.skuId, 10, false],
    ] as const)
      await h
        .http()
        .post(`${HH}/receipts/${id}/scan`)
        .set(w.op.auth)
        .set(idem())
        .send({ barcode: barcodeOf(sku), qty, damaged })
        .expect(200);
    const done = await h.http().post(`${API}/receipts/${id}/complete`).set(w.sup.auth).send({}).expect(200);
    expect(done.body.discrepancies).toHaveLength(1);
    expect(done.body.discrepancies[0]).toMatchObject({
      discrepancyType: 'damaged',
      qty: '1.000',
      status: 'open',
    });
    expect((await byBin(h, l0!.skuId, w.wh))['DAMAGED:damaged']).toBe(1);
    expect((await exceptionOf(done.body.discrepancies[0].id))!.status).toBe('open');
  });
});

describe('AC-23 bin-tracked putaway, pick and count on the handheld', () => {
  it('AC-23 stock is tracked by bin: putaway, pick and count work by bin on the handheld', async () => {
    const s = uniq().slice(-5);
    const pickA = await bin(`A${s}`, 'pick');
    await bin(`R${s}`, 'reserve');
    const { skus, barcodeOf } = await shippedPo(h, w, []);
    const sku = skus[0]!.id;
    const other = skus[1]!.id;

    // A clean receipt (no in-transit leg) goes into quarantine; the operator may complete it.
    const rc = await h
      .http()
      .post(`${API}/receipts`)
      .set(w.sup.auth)
      .send({
        locationId: w.wh,
        sourceType: 'shipment',
        sourceId: randomUUID(),
        lines: [{ skuId: sku, qtyExpected: '10', unitCost: '400' }],
      })
      .expect(201);
    await h
      .http()
      .post(`${HH}/receipts/${rc.body.id}/scan`)
      .set(w.op.auth)
      .set(idem())
      .send({ barcode: barcodeOf(sku), qty: 10 })
      .expect(200);
    const done = await h
      .http()
      .post(`${API}/receipts/${rc.body.id}/complete`)
      .set(w.op.auth)
      .send({})
      .expect(200);
    expect(done.body.status).toBe('completed');
    expect(await events('wms.receipt.completed', rc.body.id)).toHaveLength(1);

    // Putaway waits for the receipt check; QC rejects 1 unit (→ damaged) and releases 9 into a putaway task.
    const rel = await h
      .http()
      .post(`${API}/receipts/${rc.body.id}/release`)
      .set(w.qc.auth)
      .send({ lines: [{ lineId: done.body.lines[0].id, qtyRejected: '1' }], suggestedBinId: pickA });
    expect(rel.status, JSON.stringify(rel.body)).toBe(200);
    expect(rel.body.inspectionStatus).toBe('released');
    const tasks = await h.http().get(`${HH}/putaway-tasks?locationId=${w.wh}`).set(w.op.auth).expect(200);
    const task = tasks.body.find((t: { receiptLineId: string }) => t.receiptLineId === done.body.lines[0].id);
    expect(task).toMatchObject({ qty: '9.000', fromBinCode: 'QUARANTINE', suggestedBinCode: `A${s}` });

    // Putaway: scan from bin, item and destination. Working bins and over-quantities are refused.
    const confirm = (b: Record<string, unknown>) =>
      h.http().post(`${HH}/putaway-tasks/${task.id}/confirm`).set(w.op.auth).set(idem()).send(b);
    expect(
      (await confirm({ fromBinCode: 'QUARANTINE', toBinCode: 'DAMAGED', barcode: barcodeOf(sku), qty: '1' }))
        .body.code,
    ).toBe('WMS_PUTAWAY_BIN_TYPE');
    expect((await confirm({ toBinCode: `A${s}`, barcode: barcodeOf(other), qty: '1' })).body.code).toBe(
      'WMS_WRONG_ITEM',
    );
    expect((await confirm({ toBinCode: `A${s}`, barcode: barcodeOf(sku), qty: '10' })).body.code).toBe(
      'WMS_PUTAWAY_OVER',
    );
    expect(
      (await confirm({ fromBinCode: 'QUARANTINE', toBinCode: `A${s}`, barcode: barcodeOf(sku), qty: '6' }))
        .status,
    ).toBe(200);
    const last = await confirm({ toBinCode: `r${s}`, barcode: barcodeOf(sku), qty: '3' });
    expect(last.status, JSON.stringify(last.body)).toBe(200);
    expect(last.body.status).toBe('completed');
    const placed = await byBin(h, sku, w.wh);
    expect(placed).toMatchObject({ [`A${s}:available`]: 6, [`R${s}:available`]: 3, 'DAMAGED:damaged': 1 });
    expect(placed['QUARANTINE:quarantine'] ?? 0).toBe(0);

    // Bin-to-bin move on the handheld, and the bin enquiry.
    await h
      .http()
      .post(`${HH}/bin-moves`)
      .set(w.op.auth)
      .set(idem())
      .send({ locationId: w.wh, fromBinCode: `R${s}`, toBinCode: `A${s}`, barcode: barcodeOf(sku), qty: '1' })
      .expect(201);
    const inA = await h.http().get(`${HH}/bins/A${s}/contents?locationId=${w.wh}`).set(w.op.auth).expect(200);
    expect(inA.body.items).toEqual([
      expect.objectContaining({ skuId: sku, stockStatus: 'available', qtyOnHand: '7.000' }),
    ]);

    // Pick for a transfer to the Mumbai store: tasks point at the reserved bins; scan bin + SKU, never over.
    const tr = await h
      .http()
      .post('/api/v1/admin/inv/transfers')
      .set(w.merch.auth)
      .send({
        fromLocationId: w.wh,
        toLocationId: w.mum,
        transferType: 'replenishment',
        lines: [{ skuId: sku, qty: 5 }],
      });
    expect(tr.status, JSON.stringify(tr.body)).toBe(201);
    await h.http().post(`/api/v1/admin/inv/transfers/${tr.body.id}/approve`).set(w.merch.auth).expect(200);
    await h
      .http()
      .post(`${API}/pick-lists`)
      .set(w.op.auth)
      .send({ purpose: 'transfer', transferId: tr.body.id })
      .expect(403);
    const pl = await h
      .http()
      .post(`${API}/pick-lists`)
      .set(w.sup.auth)
      .send({ purpose: 'transfer', transferId: tr.body.id, assignedTo: w.op.id });
    expect(pl.status, JSON.stringify(pl.body)).toBe(201);
    expect(pl.body.purpose).toBe('transfer');
    const ptasks = pl.body.tasks as { id: string; binCode: string; qtyToPick: number }[];
    expect(ptasks.reduce((n, t) => n + t.qtyToPick, 0)).toBe(5);
    const mine = await h.http().get(`${HH}/pick-lists?mine=true&status=open`).set(w.op.auth).expect(200);
    expect(mine.body.map((x: { id: string }) => x.id)).toContain(pl.body.id);

    const pick = (t: { id: string }, b: Record<string, unknown>) =>
      h
        .http()
        .post(`${HH}/pick-lists/${pl.body.id}/tasks/${t.id}/confirm`)
        .set(w.op.auth)
        .set(idem())
        .send(b);
    const t0 = ptasks[0]!;
    const wrongBin = t0.binCode === `A${s}` ? `R${s}` : `A${s}`;
    expect((await pick(t0, { binCode: wrongBin, barcode: barcodeOf(sku), qty: 1 })).body.code).toBe(
      'WMS_WRONG_BIN',
    );
    expect((await pick(t0, { binCode: t0.binCode, barcode: barcodeOf(other), qty: 1 })).body.code).toBe(
      'WMS_WRONG_ITEM',
    );
    expect(
      (await pick(t0, { binCode: t0.binCode, barcode: barcodeOf(sku), qty: t0.qtyToPick + 1 })).body.code,
    ).toBe('WMS_PICK_OVER');
    let cur;
    for (const t of ptasks)
      cur = await pick(t, { binCode: t.binCode, barcode: barcodeOf(sku), qty: t.qtyToPick });
    expect(cur!.status).toBe(200);
    expect(cur!.body.status).toBe('completed');

    // Pack into a carton (never more than picked), label it and dispatch: the transfer goes in transit.
    const over = await h
      .http()
      .post(`${API}/packages`)
      .set(w.op.auth)
      .send({ pickListId: pl.body.id, lines: [{ barcode: barcodeOf(sku), qty: 6 }] });
    expect(over.body.code).toBe('WMS_PACK_EXCEEDS_PICKED');
    const pkg = await h
      .http()
      .post(`${API}/packages`)
      .set(w.op.auth)
      .send({
        pickListId: pl.body.id,
        weightKg: '4.2',
        dimsCm: '60x40x40',
        lines: [{ barcode: barcodeOf(sku), qty: 5 }],
      });
    expect(pkg.status, JSON.stringify(pkg.body)).toBe(201);
    expect(pkg.body).toMatchObject({ packageType: 'carton', transferOrderId: tr.body.id, status: 'packed' });
    const lab = await h
      .http()
      .post(`${API}/packages/${pkg.body.id}/label`)
      .set(w.op.auth)
      .send({})
      .expect(200);
    expect(lab.body.labelFileId).toBeTruthy();
    await h.http().post(`${API}/packages/${pkg.body.id}/dispatch`).set(w.op.auth).expect(403);
    const disp = await h.http().post(`${API}/packages/${pkg.body.id}/dispatch`).set(w.sup.auth);
    expect(disp.status, JSON.stringify(disp.body)).toBe(200);
    expect(disp.body.dispatched[0].status).toBe('dispatched');
    const trAfter = await h
      .http()
      .get(`/api/v1/admin/inv/transfers/${tr.body.id}`)
      .set(w.merch.auth)
      .expect(200);
    expect(trAfter.body.status).toBe('dispatched');
    expect((await h.app.get(StockService).onHand(sku, w.mum)).inTransit).toBe(5);
    expect(await events('wms.package.dispatched', pkg.body.id)).toHaveLength(1);
    const binsAfter = await byBin(h, sku, w.wh);
    expect((binsAfter[`A${s}:available`] ?? 0) + (binsAfter[`R${s}:available`] ?? 0)).toBe(4);

    // Count by bin: HO plans a bin cycle count; the operator counts bin A blind on the handheld.
    const plan = await h
      .http()
      .post('/api/v1/admin/inv/count-plans')
      .set(w.ho.auth)
      .send({
        locationId: w.wh,
        countType: 'bin_cycle',
        scope: { binIds: [pickA] },
        scheduledOn: '2026-12-04',
      })
      .expect(201);
    await h.http().post(`/api/v1/admin/inv/count-plans/${plan.body.id}/start`).set(w.ho.auth).expect(200);
    const blind = await h
      .http()
      .get(`${HH}/count-plans/${plan.body.id}/bins/A${s}`)
      .set(w.op.auth)
      .expect(200);
    expect(blind.body.bin.code).toBe(`A${s}`);
    expect(blind.body.lines.length).toBeGreaterThan(0);
    expect(blind.body.lines[0].snapshotQty).toBeUndefined();
    const counted = await h
      .http()
      .post(`${HH}/count-plans/${plan.body.id}/bins/A${s}/counts`)
      .set(w.op.auth)
      .set(idem())
      .send({ lines: [{ barcode: barcodeOf(sku), countedQty: binsAfter[`A${s}:available`] ?? 0 }] });
    expect(counted.status, JSON.stringify(counted.body)).toBe(200);
    const line = counted.body.lines.find((l: { skuId: string }) => l.skuId === sku);
    expect(line.countedQty).toBe(binsAfter[`A${s}:available`] ?? 0);
    expect(line.binId).toBe(pickA);

    // Reports read by bin.
    const occ = await h
      .http()
      .get(`${API}/reports/bin-occupancy?locationId=${w.wh}`)
      .set(w.sup.auth)
      .expect(200);
    expect(occ.body.find((b: { code: string }) => b.code === `A${s}`).occupied).toBe(true);
    const prod = await h
      .http()
      .get(`${API}/reports/pick-productivity?locationId=${w.wh}`)
      .set(w.sup.auth)
      .expect(200);
    expect(prod.body.some((r: { userId: string }) => r.userId === w.op.id)).toBe(true);
  });
});

describe('online picking, parcels and the courier manifest', () => {
  it('picks reserved order lines, refuses dispatch without an AWB and dispatches through the manifest', async () => {
    const s = uniq().slice(-5);
    await bin(`O${s}`, 'pick');
    const { skus, barcodeOf } = await shippedPo(h, w, []);
    const sku = skus[2]!.id;
    const st = h.app.get(StockService);
    await RequestContext.asSystem(() => seedStock(h, sku, w.wh, 3));
    const orderLine = randomUUID();
    const fulfilmentId = randomUUID();
    const res = (await RequestContext.asSystem(() =>
      st.reserve({
        skuId: sku,
        locationId: w.wh,
        qty: 2,
        sourceType: 'online_order_line',
        sourceId: orderLine,
      }),
    )) as { id: string };
    const pl = await h
      .http()
      .post(`${API}/pick-lists`)
      .set(w.sup.auth)
      .send({
        purpose: 'online',
        locationId: w.wh,
        fulfilments: [{ fulfilmentId, lines: [{ orderLineId: orderLine, reservationId: res.id }] }],
      });
    expect(pl.status, JSON.stringify(pl.body)).toBe(201);
    for (const t of pl.body.tasks as { id: string; binCode: string; qtyToPick: number }[])
      await h
        .http()
        .post(`${HH}/pick-lists/${pl.body.id}/tasks/${t.id}/confirm`)
        .set(w.op.auth)
        .set(idem())
        .send({ binCode: t.binCode, barcode: barcodeOf(sku), qty: t.qtyToPick })
        .expect(200);
    const pkg = await h
      .http()
      .post(`${API}/packages`)
      .set(w.op.auth)
      .send({ pickListId: pl.body.id, fulfilmentId, weightKg: '0.4', lines: [{ skuId: sku, qty: 2 }] })
      .expect(201);
    expect(pkg.body.packageType).toBe('parcel');
    const noAwb = await h.http().post(`${API}/packages/${pkg.body.id}/dispatch`).set(w.sup.auth);
    expect(noAwb.body.code).toBe('WMS_AWB_REQUIRED');
    await h
      .http()
      .post(`${API}/packages/${pkg.body.id}/label`)
      .set(w.op.auth)
      .send({ courierCode: 'DELHIVERY', courierAwb: `AWB${s}` })
      .expect(200);
    const man = await h
      .http()
      .post(`${API}/manifests`)
      .set(w.sup.auth)
      .send({ locationId: w.wh, courierCode: 'DELHIVERY', packageIds: [pkg.body.id] });
    expect(man.status, JSON.stringify(man.body)).toBe(201);
    expect(man.body.packages[0].status).toBe('dispatched');
    expect(man.body.fileId).toBeTruthy();
    expect((await st.onHand(sku, w.wh)).available).toBe(1);
    expect(
      (await RequestContext.asSystem(() => st.getReservation(res.id))) as { status: string },
    ).toMatchObject({
      status: 'consumed',
    });
  });
});
