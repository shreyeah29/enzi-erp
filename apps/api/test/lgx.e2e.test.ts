import { randomUUID } from 'node:crypto';
import { Decimal } from '@enzi/domain-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IntercompanyService } from '../src/modules/fin/index.js';
import { ShipmentService } from '../src/modules/lgx/index.js';
import { RequestContext } from '../src/platform/context/request-context.js';
import { OrgService } from '../src/platform/org/org.service.js';
import { Harness } from './support/harness.js';
import {
  addDocs,
  bookAndDepart,
  createShipment,
  customsEntry,
  DOCS,
  LGX,
  type LgxWorld,
  lgxWorld,
  releasedPo,
  storedFile,
  toCleared,
} from './support/lgx.js';
import { inDays } from './support/src.js';
import { idem } from './support/wms.js';

const h = new Harness();
let w: LgxWorld;

const today = () => inDays(0);
const poLine = (id: string) =>
  h.db.one<{ qty_released: string; qty_shipped: string; qty_received: string }>(
    `SELECT qty_released, qty_shipped, qty_received FROM src.po_line WHERE id = $1`,
    [id],
  );
const balance = (skuId: string, locationId: string, owner: string, status = 'in_transit') =>
  h.db
    .one<{ q: string }>(
      `SELECT coalesce(sum(qty_on_hand),0)::text AS q FROM inv.stock_balance
       WHERE sku_id = $1 AND location_id = $2 AND owner_legal_entity_id = $3 AND stock_status = $4`,
      [skuId, locationId, owner, status],
    )
    .then((r) => Number(r!.q));
const avgCost = (skuId: string, le: string) =>
  h.db
    .one<{ avg_unit_cost: string }>(
      `SELECT avg_unit_cost FROM inv.item_cost WHERE sku_id = $1 AND legal_entity_id = $2`,
      [skuId, le],
    )
    .then((r) => r?.avg_unit_cost ?? null);
const events = (type: string, aggregateId: string) =>
  h.db.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM intg.outbox_event WHERE event_type = $1 AND aggregate_id = $2 ORDER BY occurred_at`,
    [type, aggregateId],
  );
const fx = (from: string, to: string) => h.app.get(OrgService).fxRate(from, to, today());

beforeAll(async () => {
  await h.start();
  w = await lgxWorld(h);
});
afterAll(() => h.stop());

describe('AC-17 consolidation and split', () => {
  it('AC-17 one shipment holds lines from 3 POs, one PO splits across 2 shipments, and shipped totals reconcile', async () => {
    const a = await releasedPo(h, w, [100, 50, 0]);
    const b = await releasedPo(h, w, [30, 0, 0]);
    const c = await releasedPo(h, w, [0, 20, 0]);

    // Shipment 1 consolidates three POs.
    const s1 = await createShipment(h, w, [
      { poLineId: a.lines[0]!.id, qty: 40, grossWeightKg: '12', cartons: 2 },
      { poLineId: b.lines[0]!.id, qty: 30, grossWeightKg: '9', cartons: 1 },
      { poLineId: c.lines[1]!.id, qty: 20, grossWeightKg: '6', cartons: 1 },
    ]);
    expect(s1.status).toBe('planned');
    expect(new Set(s1.lines.map((l) => l.poLineId)).size).toBe(3);

    // Shipment 2 takes the rest of PO A's released quantity (split), and an air lot of the M size.
    const s2 = await createShipment(
      h,
      w,
      [
        { poLineId: a.lines[0]!.id, qty: 60, grossWeightKg: '18' },
        { poLineId: a.lines[1]!.id, qty: 50, grossWeightKg: '15' },
      ],
      { mode: 'air', isUrgent: true },
    );

    // Nothing more is releasable for PO A size S: a third shipment is refused, before any departure.
    const over = await h
      .http()
      .post(`${LGX}/shipments`)
      .set(w.lc.auth)
      .send({
        mode: 'sea',
        destinationLocationId: w.wh,
        inTransitLocationId: w.inTransitLocationId,
        lines: [{ poLineId: a.lines[0]!.id, qty: 1 }],
      });
    expect(over.status).toBe(422);
    expect(over.body.code).toBe('SRC_SHIP_EXCEEDS_RELEASED');
    // Raising a planned line beyond released is refused too; lowering is fine.
    const up = await h
      .http()
      .patch(`${LGX}/shipments/${s1.id}/lines/${s1.lines[0]!.id}`)
      .set(w.lc.auth)
      .send({ qty: 41 });
    expect(up.status).toBe(422);
    // A PO line not released at all cannot ship.
    const none = await h
      .http()
      .post(`${LGX}/shipments/${s1.id}/lines`)
      .set(w.lc.auth)
      .send({ lines: [{ poLineId: c.lines[2]!.id, qty: 1 }] });
    expect(none.status).toBe(422);

    await bookAndDepart(h, w, s1.id);
    await bookAndDepart(h, w, s2.id);
    // Lines are frozen after departure.
    const frozen = await h
      .http()
      .patch(`${LGX}/shipments/${s1.id}/lines/${s1.lines[0]!.id}`)
      .set(w.lc.auth)
      .send({ qty: 10 });
    expect(frozen.status).toBe(422);
    await h.drainEvents();

    // SRC shipped quantities equal the sum of shipment lines per PO line.
    const lines = await h.db.query<{ po_line_id: string; total: number }>(
      `SELECT po_line_id, sum(qty_shipped)::int AS total FROM lgx.shipment_line WHERE shipment_id = ANY($1) GROUP BY po_line_id`,
      [[s1.id, s2.id]],
    );
    expect(lines).toHaveLength(4);
    for (const l of lines) expect(Number((await poLine(l.po_line_id))!.qty_shipped)).toBe(l.total);
    expect(Number((await poLine(a.lines[0]!.id))!.qty_shipped)).toBe(100);
    expect(Number((await poLine(b.lines[0]!.id))!.qty_shipped)).toBe(30);
    expect(Number((await poLine(c.lines[1]!.id))!.qty_shipped)).toBe(20);
    const po = await h.http().get(`/api/v1/admin/src/purchase-orders/${b.id}`).set(w.src.sm.auth).expect(200);
    expect(po.body.status).toBe('partially_shipped');

    // INV: the goods are SG-owned and in transit at the virtual location (none at the warehouse).
    expect(await balance(a.lines[0]!.skuId, w.inTransitLocationId, w.sg)).toBe(100);
    expect(await balance(b.lines[0]!.skuId, w.inTransitLocationId, w.sg)).toBe(30);
    expect(await balance(a.lines[0]!.skuId, w.wh, w.sg, 'available')).toBe(0);
    const unit = Decimal.of('6')
      .mul(await fx('USD', 'SGD'))
      .round(4)
      .toFixed(4);
    expect(await avgCost(a.lines[0]!.skuId, w.sg)).toBe(unit);

    // The departure event carries {shipmentId, lines:[{poLineId, qty}]}.
    const [ev] = await events('lgx.shipment.departed', s1.id);
    expect(ev!.payload.shipmentId).toBe(s1.id);
    expect((ev!.payload.lines as { poLineId: string; qty: string }[]).map((l) => l.qty)).toEqual([
      '40',
      '30',
      '20',
    ]);

    // The shipment view reconciles its totals.
    const v = await h.http().get(`${LGX}/shipments/${s1.id}`).set(w.lc.auth).expect(200);
    expect(v.body.totals).toEqual({ qtyShipped: 90, cartons: 4, grossWeightKg: '27.000' });
    expect(v.body.status).toBe('departed');
  });
});

describe('AC-18 documents and bill of entry gate customs clearance', () => {
  it('AC-18 a shipment cannot be customs-cleared without the 7 document types and a bill of entry', async () => {
    const p = await releasedPo(h, w, [10, 0, 0]);
    const s = await createShipment(h, w, [{ poLineId: p.lines[0]!.id, qty: 10, grossWeightKg: '3' }]);
    await bookAndDepart(h, w, s.id);

    // Not yet arrived.
    const early = await h.http().post(`${LGX}/shipments/${s.id}/clear-customs`).set(w.lc.auth).send({});
    expect(early.status).toBe(409);
    await h.http().post(`${LGX}/shipments/${s.id}/arrive`).set(w.lc.auth).send({}).expect(200);

    // Six of seven documents.
    await addDocs(
      h,
      w,
      s.id,
      DOCS.filter((d) => d !== 'inspection_certificate'),
    );
    const missing = await h.http().post(`${LGX}/shipments/${s.id}/clear-customs`).set(w.lc.auth).send({});
    expect(missing.status).toBe(422);
    expect(missing.body.code).toBe('LGX_DOCUMENTS_MISSING');
    const view = await h.http().get(`${LGX}/shipments/${s.id}`).set(w.lc.auth).expect(200);
    expect(view.body.missingDocuments).toEqual(['inspection_certificate']);

    // A document needs a stored file; the same number cannot be recorded twice.
    const noFile = await h
      .http()
      .post(`${LGX}/shipments/${s.id}/documents`)
      .set(w.lc.auth)
      .send({ docType: 'inspection_certificate', docNo: 'IC-1', docDate: today(), fileId: randomUUID() });
    expect(noFile.status).toBe(404);
    await addDocs(h, w, s.id, ['inspection_certificate']);
    const dup = await h
      .http()
      .post(`${LGX}/shipments/${s.id}/documents`)
      .set(w.lc.auth)
      .send({
        docType: 'inspection_certificate',
        docNo: `INSPECTION_CERTIFICATE-${s.id.slice(-6)}`,
        docDate: today(),
        fileId: await storedFile(h, w.lc),
      });
    expect(dup.status).toBe(409);

    // All seven documents, but no bill of entry yet.
    const noBoe = await h.http().post(`${LGX}/shipments/${s.id}/clear-customs`).set(w.lc.auth).send({});
    expect(noBoe.status).toBe(422);
    expect(noBoe.body.code).toBe('LGX_BILL_OF_ENTRY_MISSING');

    // The bill of entry (Finance enters duty, §4.7 (f) / §11.3: not the Logistics Coordinator); its duty components
    // become charges payable by IN.
    const byCoordinator = await h
      .http()
      .put(`${LGX}/shipments/${s.id}/customs-entry`)
      .set(w.lc.auth)
      .send({
        billOfEntryNo: 'BE-LC-1',
        beDate: today(),
        portCode: 'INNSA1',
        assessableValueInr: '1',
        bcdAmount: '1',
      });
    expect(byCoordinator.status).toBe(403);
    await customsEntry(h, w, s.id);
    const lc = await h.http().get(`${LGX}/shipments/${s.id}/landed-cost`).set(w.fc.auth).expect(200);
    const duty = lc.body.charges.map(
      (c: { chargeType: string; amount: string; isRecoverableTax: boolean; payerLegalEntityId: string }) => [
        c.chargeType,
        c.amount,
        c.isRecoverableTax,
        c.payerLegalEntityId === w.inLe,
      ],
    );
    expect(duty).toEqual([
      ['duty_bcd', '1000.0000', false, true],
      ['duty_sws', '100.0000', false, true],
      ['import_igst', '2000.0000', true, true],
    ]);

    // A warehouse operator cannot clear customs.
    const denied = await h.http().post(`${LGX}/shipments/${s.id}/clear-customs`).set(w.op.auth).send({});
    expect(denied.status).toBe(403);
    const ok = await h.http().post(`${LGX}/shipments/${s.id}/clear-customs`).set(w.lc.auth).send({});
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.shipment.status).toBe('customs_cleared');
  });
});

describe('AC-19 ownership transfer on clearance', () => {
  it('AC-19 on clearance stock ownership moves from SG to IN at the configured transfer price and FIN invoices it', async () => {
    // The transfer price rule is FIN's: cost plus the markup configured for the seller [ASM OD-07].
    await h.db.query(
      `INSERT INTO fin.setting (id, legal_entity_id, key, value) VALUES ($1, $2, 'ic.markup_pct', '12.5')`,
      [randomUUID(), w.sg],
    );
    const p = await releasedPo(h, w, [24, 16, 0], '7.5');
    const s = await createShipment(h, w, [
      { poLineId: p.lines[0]!.id, qty: 24, grossWeightKg: '7.2' },
      { poLineId: p.lines[1]!.id, qty: 16, grossWeightKg: '4.8' },
    ]);
    const [skuS, skuM] = [p.lines[0]!.skuId, p.lines[1]!.skuId];
    await bookAndDepart(h, w, s.id);
    expect(await balance(skuS, w.inTransitLocationId, w.sg)).toBe(24);

    const out = await toCleared(h, w, s.id, { departed: true });

    // INV: SG no longer owns the goods; IN owns them in transit, ready for the warehouse receipt.
    expect(await balance(skuS, w.inTransitLocationId, w.sg)).toBe(0);
    expect(await balance(skuM, w.inTransitLocationId, w.sg)).toBe(0);
    expect(await balance(skuS, w.inTransitLocationId, w.inLe)).toBe(24);
    expect(await balance(skuM, w.inTransitLocationId, w.inLe)).toBe(16);
    const moves = await h.db.query<{ movement_type: string; owner_legal_entity_id: string; qty: string }>(
      `SELECT movement_type, owner_legal_entity_id, qty FROM inv.stock_movement WHERE source_type = 'lgx.shipment' AND source_id = $1
       AND sku_id = $2 ORDER BY posted_at, movement_no`,
      [s.id, skuS],
    );
    expect(moves.map((m) => [m.movement_type, m.owner_legal_entity_id, Number(m.qty)])).toEqual([
      ['import_in_transit', w.sg, 24],
      ['ownership_transfer_out', w.sg, -24],
      ['ownership_transfer_in', w.inLe, 24],
    ]);

    // Transfer price: SG cost (USD 7.5 in SGD) plus 12.5 %, valued in INR for India's item cost.
    const sgCost = Decimal.of('7.5')
      .mul(await fx('USD', 'SGD'))
      .round(4);
    const icPrice = sgCost.mul('1.125').round(4);
    const inUnit = icPrice.mul(await fx('SGD', 'INR')).round(4);
    expect(out.clearance.lines[0]!.importerUnitCost).toBe(inUnit.toFixed(4));
    expect(await avgCost(skuS, w.inLe)).toBe(inUnit.toFixed(4));

    // The clearance event for FIN, under both names (spec catalogue and M3 integration).
    for (const type of ['lgx.customs.cleared', 'lgx.shipment.cleared']) {
      const [e] = await events(type, s.id);
      expect(e!.payload).toMatchObject({
        shipmentId: s.id,
        sellerEntityId: w.sg,
        buyerEntityId: w.inLe,
        transferPrice: { method: 'cost_plus', markupPct: '12.5000', currency: 'SGD' },
        total: icPrice.mul(40).round(4).toFixed(4),
      });
    }

    // FIN creates the intercompany invoice at that price (and the duty accrual for India).
    await h.drainEvents();
    const inv = await h.db.one<{
      id: string;
      seller_entity_id: string;
      buyer_entity_id: string;
      markup_pct: string;
      total: string;
      currency: string;
    }>(`SELECT * FROM fin.intercompany_invoice WHERE shipment_id = $1`, [s.id]);
    expect(inv).toMatchObject({
      seller_entity_id: w.sg,
      buyer_entity_id: w.inLe,
      markup_pct: '12.5000',
      currency: 'SGD',
    });
    expect(inv!.total).toBe(icPrice.mul(40).round(4).toFixed(4));
    const icLines = await h.db.query<{ unit_price: string }>(
      `SELECT unit_price FROM fin.intercompany_invoice_line WHERE ic_invoice_id = $1 ORDER BY line_no`,
      [inv!.id],
    );
    expect(icLines.map((l) => l.unit_price)).toEqual([icPrice.toFixed(4), icPrice.toFixed(4)]);
    const accrual = await h.db.one<{ duty_amount: string }>(
      `SELECT duty_amount FROM fin.landed_cost_posting WHERE shipment_id = $1 AND kind = 'accrual'`,
      [s.id],
    );
    expect(accrual?.duty_amount).toBe('1100.0000'); // BCD + SWS; import IGST is recoverable [ASM OD-31]

    // Clearing twice is refused.
    const again = await h.http().post(`${LGX}/shipments/${s.id}/clear-customs`).set(w.lc.auth).send({});
    expect(again.status).toBe(409);
  });
});

describe('AC-20 landed cost', () => {
  it('AC-20 freight is allocated by weight and duty by value, Σ allocations = charges, and item cost updates', async () => {
    const p = await releasedPo(h, w, [30, 30, 30], '5');
    // SKU weight is the default line weight [OWN DQ 5.6].
    await h.db.query(`UPDATE pim.sku SET unit_weight_kg = 0.25 WHERE id = $1`, [p.lines[2]!.skuId]);
    const s = await createShipment(h, w, [
      { poLineId: p.lines[0]!.id, qty: 30, grossWeightKg: '7.5' },
      { poLineId: p.lines[1]!.id, qty: 10, grossWeightKg: '7.5' },
      { poLineId: p.lines[2]!.id, qty: 30 },
    ]);
    expect(s.lines.map((l) => (l as unknown as { grossWeightKg: string }).grossWeightKg)).toEqual([
      '7.500',
      '7.500',
      '7.500',
    ]);
    await toCleared(h, w, s.id);
    await h.drainEvents(); // FIN: intercompany invoice and duty accrual
    const skus = p.lines.map((l) => l.skuId);
    const before = await Promise.all(skus.map((k) => avgCost(k, w.inLe)));

    // Charges: freight USD (payer SG by default), insurance estimated, clearance to be waived.
    const freight = await h
      .http()
      .post(`${LGX}/shipments/${s.id}/charges`)
      .set(w.lc.auth)
      .send({ chargeType: 'freight', amount: '100', currency: 'USD' });
    expect(freight.status, JSON.stringify(freight.body)).toBe(201);
    const fr = freight.body.charges.find((c: { chargeType: string }) => c.chargeType === 'freight');
    expect(fr).toMatchObject({ payerLegalEntityId: w.sg, allocationBasis: 'weight', status: 'actual' });
    const ins = await h
      .http()
      .post(`${LGX}/shipments/${s.id}/charges`)
      .set(w.ap.auth)
      .send({ chargeType: 'insurance', amount: '333.33', currency: 'INR', status: 'estimated' })
      .expect(201);
    const insId = ins.body.charges.find((c: { chargeType: string }) => c.chargeType === 'insurance').id;

    // Received in full (WMS reports it).
    await RequestContext.asSystem(() =>
      h.app.get(ShipmentService).recordReceived(s.id, {
        sourceType: 'test.receipt',
        sourceId: randomUUID(),
        complete: true,
        lines: s.lines.map((l) => ({ shipmentLineId: l.id, qtyReceived: l.qtyShipped, qtyDamaged: 0 })),
      }),
    );

    // Not finalisable: insurance is estimated and clearance is missing.
    const blocked = await h.http().post(`${LGX}/shipments/${s.id}/finalise-landed-cost`).set(w.fc.auth);
    expect(blocked.status).toBe(422);
    expect(blocked.body.code).toBe('LGX_CHARGES_INCOMPLETE');
    expect(JSON.parse(blocked.body.detail)).toMatchObject({
      estimated: 1,
      missing: ['insurance', 'clearance'],
    });
    await h.http().patch(`${LGX}/charges/${insId}`).set(w.ap.auth).send({ status: 'actual' }).expect(200);
    // Only Finance waives; the logistics coordinator cannot.
    const noWaive = await h.http().post(`${LGX}/shipments/${s.id}/charges`).set(w.lc.auth).send({
      chargeType: 'clearance',
      amount: '0',
      currency: 'INR',
      status: 'waived',
      waiveNote: 'broker in duty',
    });
    expect(noWaive.status).toBe(403);
    await h
      .http()
      .post(`${LGX}/shipments/${s.id}/charges`)
      .set(w.fc.auth)
      .send({
        chargeType: 'clearance',
        amount: '0',
        currency: 'INR',
        status: 'waived',
        waiveNote: 'included by broker',
      })
      .expect(201);
    // The AP accountant may enter charges but not finalise.
    const apFinal = await h.http().post(`${LGX}/shipments/${s.id}/finalise-landed-cost`).set(w.ap.auth);
    expect(apFinal.status).toBe(403);

    const fin = await h.http().post(`${LGX}/shipments/${s.id}/finalise-landed-cost`).set(w.fc.auth);
    expect(fin.status, JSON.stringify(fin.body)).toBe(200);
    expect(fin.body.shipment.status).toBe('costed');

    // Σ allocations = charge (INR) exactly, for every allocated charge.
    const sums = await h.db.query<{ charge_type: string; amount_inr: string; allocated: string; n: number }>(
      `SELECT c.charge_type, c.amount_inr, sum(a.allocated_amount_inr)::numeric(18,4)::text AS allocated, count(a.id)::int AS n
       FROM lgx.cost_charge c LEFT JOIN lgx.landed_cost_allocation a ON a.cost_charge_id = c.id
       WHERE c.shipment_id = $1 GROUP BY c.id ORDER BY c.charge_type`,
      [s.id],
    );
    const byType = Object.fromEntries(sums.map((r) => [r.charge_type, r]));
    const freightInr = Decimal.of('100')
      .mul(await fx('USD', 'INR'))
      .round(2);
    expect(byType.freight!.amount_inr).toBe(freightInr.toFixed(4));
    for (const t of ['freight', 'insurance', 'duty_bcd', 'duty_sws']) {
      expect(byType[t]!.n).toBe(3);
      expect(byType[t]!.allocated).toBe(byType[t]!.amount_inr);
    }
    expect(byType.import_igst!.n).toBe(0); // recoverable, not cost [ASM OD-31]
    expect(byType.clearance!.n).toBe(0); // waived

    const alloc = await h.db.query<{
      charge_type: string;
      line_no: number;
      basis_value: string;
      amt: string;
    }>(
      `SELECT c.charge_type, l.line_no, a.basis_value, a.allocated_amount_inr AS amt FROM lgx.landed_cost_allocation a
       JOIN lgx.cost_charge c ON c.id = a.cost_charge_id JOIN lgx.shipment_line l ON l.id = a.shipment_line_id
       WHERE c.shipment_id = $1 ORDER BY c.charge_type, l.line_no`,
      [s.id],
    );
    const of = (t: string) => alloc.filter((a) => a.charge_type === t);
    // Freight by weight: equal weights -> equal thirds, remainder to the largest fractions.
    expect(of('freight').map((a) => a.basis_value)).toEqual(['7.5000', '7.5000', '7.5000']);
    expect(
      of('freight')
        .map((a) => Decimal.of(a.amt))
        .map((d) => d.sub(freightInr.div(3)).abs().lte('0.01')),
    ).toEqual([true, true, true]);
    // Duty by value: lines 1 and 3 hold 30 units, line 2 holds 10 -> BCD 1000 splits 428.57 / 142.86 / 428.57.
    expect(of('duty_bcd').map((a) => a.amt)).toEqual(['428.5700', '142.8600', '428.5700']);
    expect(of('duty_sws').map((a) => a.amt)).toEqual(['42.8600', '14.2800', '42.8600']);

    // Item cost (IN) rises by the allocated landed cost per unit.
    const perLine = (n: number) => Decimal.sum(alloc.filter((a) => a.line_no === n).map((a) => a.amt));
    for (const [i, sku] of skus.entries()) {
      const qty = s.lines[i]!.qtyShipped;
      const expected = Decimal.of(before[i]!)
        .add(perLine(i + 1).div(qty))
        .round(4);
      expect(await avgCost(sku, w.inLe)).toBe(expected.toFixed(4));
    }
    const reval = await h.db.query(`SELECT * FROM inv.cost_revaluation WHERE source_id = $1`, [s.id]);
    expect(reval).toHaveLength(3);

    // Events for FIN, and FIN capitalises the final landed cost (reversing the duty accrual).
    const [ev] = await events('lgx.landed_cost.posted', s.id);
    expect(ev!.payload).toMatchObject({ adjustment: false, legalEntityId: w.inLe, currency: 'INR' });
    expect((await events('lgx.landed_cost.finalised', s.id)).length).toBe(1);
    await h.drainEvents();
    const postings = await h.db.query<{ kind: string; status: string }>(
      `SELECT kind, status FROM fin.landed_cost_posting WHERE shipment_id = $1 ORDER BY kind`,
      [s.id],
    );
    expect(postings).toEqual([
      { kind: 'accrual', status: 'superseded' },
      { kind: 'final', status: 'posted' },
    ]);

    // No open discrepancy: the shipment closes. A late charge posts an adjustment allocation and revalues again.
    const after = await h.http().get(`${LGX}/shipments/${s.id}`).set(w.lc.auth).expect(200);
    expect(after.body.status).toBe('closed');
    const estLate = await h
      .http()
      .post(`${LGX}/shipments/${s.id}/charges`)
      .set(w.lc.auth)
      .send({ chargeType: 'other', amount: '30', currency: 'INR', status: 'estimated' });
    expect(estLate.status).toBe(422);
    const cost0 = await avgCost(skus[1]!, w.inLe);
    await h
      .http()
      .post(`${LGX}/shipments/${s.id}/charges`)
      .set(w.lc.auth)
      .send({ chargeType: 'other', amount: '70', currency: 'INR', allocationBasis: 'qty' })
      .expect(201);
    const late = await h.db.query<{ amt: string; is_adjustment: boolean }>(
      `SELECT a.allocated_amount_inr AS amt, c.is_adjustment FROM lgx.landed_cost_allocation a JOIN lgx.cost_charge c ON c.id = a.cost_charge_id
       JOIN lgx.shipment_line l ON l.id = a.shipment_line_id WHERE c.shipment_id = $1 AND c.charge_type = 'other' ORDER BY l.line_no`,
      [s.id],
    );
    expect(late.map((r) => r.amt)).toEqual(['30.0000', '10.0000', '30.0000']);
    expect(late.every((r) => r.is_adjustment)).toBe(true);
    expect(await avgCost(skus[1]!, w.inLe)).toBe(Decimal.of(cost0!).add(1).toFixed(4));
    const adj = await events('lgx.landed_cost.posted', s.id);
    expect(adj[1]!.payload).toMatchObject({ adjustment: true, total: '70.00' });
    // FIN posts the late charge as a landed-cost adjustment: Dr inventory (stock still held), Cr accrual.
    await h.drainEvents();
    const adjPosting = await h.db.query<{
      kind: string;
      other_amount: string;
      cogs_amount: string;
      journal_id: string;
    }>(
      `SELECT kind, other_amount, cogs_amount, journal_id FROM fin.landed_cost_posting WHERE shipment_id = $1 AND kind = 'adjustment'`,
      [s.id],
    );
    expect(adjPosting).toHaveLength(1);
    expect(adjPosting[0]).toMatchObject({ other_amount: '70.0000', cogs_amount: '0.0000' });
    const adjLines = await h.db.query<{ line_role: string; debit: string; credit: string }>(
      `SELECT line_role, debit, credit FROM fin.journal_line WHERE journal_id = $1 ORDER BY line_no`,
      [adjPosting[0]!.journal_id],
    );
    expect(adjLines.map((l) => [l.line_role, l.debit, l.credit])).toEqual([
      ['inventory', '70.0000', '0.0000'],
      ['landed_cost_accrual', '0.0000', '70.0000'],
    ]);
    // Redelivery does not post twice.
    await RequestContext.asSystem(() =>
      h.app.get(IntercompanyService).postLandedCost({
        legalEntityId: w.inLe,
        shipmentId: s.id,
        kind: 'adjustment',
        sourcePostingId: (adj[1]!.payload as { postingId: string }).postingId,
        postingDate: (adj[1]!.payload as { postingDate: string }).postingDate,
        freightAmount: '0',
        dutyAmount: '0',
        otherAmount: '70',
      }),
    );
    const n = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM fin.landed_cost_posting WHERE shipment_id = $1 AND kind = 'adjustment'`,
      [s.id],
    );
    expect(n!.n).toBe(1);
  });
});

describe('LGX tracking, late shipments and discrepancies', () => {
  it('raises a late_shipment exception when a shipment misses its ETA, and resolves it on arrival', async () => {
    const p = await releasedPo(h, w, [5, 0, 0]);
    const s = await createShipment(h, w, [{ poLineId: p.lines[0]!.id, qty: 5, grossWeightKg: '2' }], {
      etd: inDays(-20),
      eta: inDays(-2),
    });
    await bookAndDepart(h, w, s.id);
    // Manual tracking from the forwarder's update; the manual forwarder port has nothing to sync.
    const ev = await h.http().post(`${LGX}/shipments/${s.id}/events`).set(w.lc.auth).send({
      eventCode: 'transshipment',
      eventAt: new Date().toISOString(),
      locationText: 'Port Klang',
      note: 'Rolled',
    });
    expect(ev.status, JSON.stringify(ev.body)).toBe(201);
    const sync = await h.http().post(`${LGX}/shipments/${s.id}/sync-tracking`).set(w.lc.auth).expect(200);
    expect(sync.body).toEqual({ imported: 0, forwarder: 'manual' });

    const run = await h.runJob('lgx.late_shipments');
    expect(run).toBeTruthy();
    const ex = await h.db.one<{ id: string; status: string }>(
      `SELECT id, status FROM ctl.exception WHERE exception_type = 'late_shipment' AND source_id = $1`,
      [s.id],
    );
    expect(ex?.status).toBe('open');
    // Idempotent: a second run raises nothing new.
    await h.runJob('lgx.late_shipments');
    const n = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM ctl.exception WHERE exception_type = 'late_shipment' AND source_id = $1`,
      [s.id],
    );
    expect(n!.n).toBe(1);

    // A revised ETA is recorded with an event; arrival resolves the exception.
    await h
      .http()
      .post(`${LGX}/shipments/${s.id}/events`)
      .set(w.lc.auth)
      .send({ eventCode: 'delayed', eventAt: new Date().toISOString(), revisedEta: inDays(0) })
      .expect(201);
    const arrived = await h
      .http()
      .post(`${LGX}/shipments/${s.id}/arrive`)
      .set(w.lc.auth)
      .send({})
      .expect(200);
    expect(arrived.body.eta).toBe(inDays(0));
    expect(arrived.body.events.map((e: { eventCode: string }) => e.eventCode)).toEqual(
      expect.arrayContaining(['booked', 'departed', 'transshipment', 'delayed', 'arrived']),
    );
    const resolved = await h.db.one<{ status: string }>(`SELECT status FROM ctl.exception WHERE id = $1`, [
      ex!.id,
    ]);
    expect(resolved?.status).toBe('resolved');
  });

  it('a short receipt keeps a discrepancy open until it is resolved, and blocks closing the shipment', async () => {
    const p = await releasedPo(h, w, [20, 10, 0]);
    const s = await createShipment(h, w, [
      { poLineId: p.lines[0]!.id, qty: 20, grossWeightKg: '5' },
      { poLineId: p.lines[1]!.id, qty: 10, grossWeightKg: '2.5' },
    ]);
    await toCleared(h, w, s.id);
    const svc = h.app.get(ShipmentService);
    const forWms = await RequestContext.asSystem(() => svc.linesForReceipt(s.id));
    expect(forWms).toMatchObject({ ownerLegalEntityId: w.inLe, inTransitLocationId: w.inTransitLocationId });
    expect(forWms.lines.map((l) => (l as { qtyOutstanding: number }).qtyOutstanding)).toEqual([20, 10]);

    const sourceId = randomUUID();
    const receipt = {
      sourceType: 'test.receipt',
      sourceId,
      complete: true,
      lines: [
        { poLineId: p.lines[0]!.id, qtyReceived: 18, qtyDamaged: 0 },
        { shipmentLineId: s.lines[1]!.id, qtyReceived: 10, qtyDamaged: 1 },
      ],
    };
    const r = await RequestContext.asSystem(() => svc.recordReceived(s.id, receipt));
    expect(r.status).toBe('received');
    // Idempotent per receipt.
    await RequestContext.asSystem(() => svc.recordReceived(s.id, receipt));
    const ds = (
      r.discrepancies as { id: string; discrepancyType: string; qty: number; exceptionId: string }[]
    ).map((d) => [d.discrepancyType, d.qty]);
    expect(ds).toEqual([
      ['short', 2],
      ['damaged', 1],
    ]);
    const [short, damaged] = r.discrepancies as { id: string; exceptionId: string }[];
    expect(
      (await h.db.one<{ status: string }>(`SELECT status FROM ctl.exception WHERE id = $1`, [
        short!.exceptionId,
      ]))!.status,
    ).toBe('open');
    expect((await events('lgx.discrepancy.raised', short!.id)).length).toBe(1);

    // Charges and finalisation: costed, but not closed while discrepancies are open.
    await h
      .http()
      .post(`${LGX}/shipments/${s.id}/charges`)
      .set(w.lc.auth)
      .send({ chargeType: 'freight', amount: '50', currency: 'USD' })
      .expect(201);
    for (const t of ['insurance', 'clearance'])
      await h
        .http()
        .post(`${LGX}/shipments/${s.id}/charges`)
        .set(w.fc.auth)
        .send({ chargeType: t, amount: '0', currency: 'INR', status: 'waived', waiveNote: 'not used' })
        .expect(201);
    await h.http().post(`${LGX}/shipments/${s.id}/finalise-landed-cost`).set(w.fc.auth).expect(200);
    expect((await h.http().get(`${LGX}/shipments/${s.id}`).set(w.lc.auth).expect(200)).body.status).toBe(
      'costed',
    );

    // Short: photo, carrier claim, settlement.
    const pic = await storedFile(h, w.lc, 'carton.jpg');
    await h
      .http()
      .post(`${LGX}/discrepancies/${short!.id}/photos`)
      .set(w.lc.auth)
      .send({ fileId: pic })
      .expect(200);
    const settleEarly = await h
      .http()
      .post(`${LGX}/discrepancies/${short!.id}/settle`)
      .set(w.lc.auth)
      .send({ settledAmount: '10', note: 'paid' });
    expect(settleEarly.status).toBe(409);
    const claimed = await h
      .http()
      .post(`${LGX}/discrepancies/${short!.id}/claim`)
      .set(w.lc.auth)
      .send({ carrierClaimNo: 'CLM-77', claimAmount: '15', claimCurrency: 'USD' })
      .expect(200);
    expect(claimed.body.status).toBe('claimed');
    expect(claimed.body.photos).toHaveLength(1);
    await h
      .http()
      .post(`${LGX}/discrepancies/${short!.id}/settle`)
      .set(w.lc.auth)
      .send({ settledAmount: '15', note: 'carrier paid in full' })
      .expect(200);

    // Damaged: write-off needs Finance approval.
    const lcWriteOff = await h
      .http()
      .post(`${LGX}/discrepancies/${damaged!.id}/write-off`)
      .set(w.lc.auth)
      .send({ note: 'torn' });
    expect(lcWriteOff.status).toBe(403);
    expect((await h.http().get(`${LGX}/shipments/${s.id}`).set(w.lc.auth).expect(200)).body.status).toBe(
      'costed',
    );
    await h
      .http()
      .post(`${LGX}/discrepancies/${damaged!.id}/write-off`)
      .set(w.fc.auth)
      .send({ note: 'one unit torn, below claim threshold' })
      .expect(200);
    expect(
      (await h.db.one<{ status: string }>(`SELECT status FROM ctl.exception WHERE id = $1`, [
        damaged!.exceptionId,
      ]))!.status,
    ).toBe('resolved');
    expect((await h.http().get(`${LGX}/shipments/${s.id}`).set(w.lc.auth).expect(200)).body.status).toBe(
      'closed',
    );
    const open = await h
      .http()
      .get(`${LGX}/discrepancies?status=active&shipmentId=${s.id}`)
      .set(w.lc.auth)
      .expect(200);
    expect(open.body).toHaveLength(0);
  });

  it('a WMS receipt against a cleared shipment marks it received and links the WMS discrepancy', async () => {
    const p = await releasedPo(h, w, [12, 0, 0]);
    const s = await createShipment(h, w, [{ poLineId: p.lines[0]!.id, qty: 12, grossWeightKg: '3' }]);
    await toCleared(h, w, s.id);
    await h.drainEvents();
    const rl = await h.http().get(`${LGX}/shipments/${s.id}/receipt-lines`).set(w.lc.auth).expect(200);
    const rc = await h
      .http()
      .post('/api/v1/admin/wms/receipts')
      .set(w.lc.auth)
      .send({
        locationId: rl.body.destinationLocationId,
        sourceType: 'shipment',
        sourceId: s.id,
        inTransitLocationId: rl.body.inTransitLocationId,
        lines: rl.body.lines.map((l: { poLineId: string; qtyOutstanding: number }) => ({
          poLineId: l.poLineId,
          qtyExpected: String(l.qtyOutstanding),
        })),
      });
    expect(rc.status, JSON.stringify(rc.body)).toBe(201);
    await h
      .http()
      .post(`/api/v1/store/wms/receipts/${rc.body.id}/scan`)
      .set(w.op.auth)
      .set(idem())
      .send({ skuId: p.lines[0]!.skuId, qty: 11, cartonNo: 'C1' })
      .expect(200);
    const done = await h
      .http()
      .post(`/api/v1/admin/wms/receipts/${rc.body.id}/complete`)
      .set(w.sup.auth)
      .send({});
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    await h.drainEvents();

    const v = await h.http().get(`${LGX}/shipments/${s.id}`).set(w.lc.auth).expect(200);
    expect(v.body.status).toBe('received');
    expect(v.body.lines[0].qtyReceived).toBe(11);
    // IN stock left transit for the warehouse (WMS import_receipt).
    expect(await balance(p.lines[0]!.skuId, w.inTransitLocationId, w.inLe)).toBe(1);
    const ds = await h.http().get(`${LGX}/discrepancies?shipmentId=${s.id}`).set(w.lc.auth).expect(200);
    expect(ds.body).toHaveLength(1);
    expect(ds.body[0]).toMatchObject({
      discrepancyType: 'short',
      qty: 1,
      sourceType: 'wms.receipt_discrepancy',
      status: 'open',
    });
    const wmsEx = await h.db.one<{ id: string }>(
      `SELECT id FROM ctl.exception WHERE source_type = 'wms.receipt_discrepancy' AND source_id = $1`,
      [ds.body[0].sourceId],
    );
    expect(ds.body[0].exceptionId).toBe(wmsEx!.id);
    // Supplier credit resolves LGX's record and WMS's exception (and so WMS's discrepancy).
    await h
      .http()
      .post(`${LGX}/discrepancies/${ds.body[0].id}/supplier-credit`)
      .set(w.lc.auth)
      .send({ note: 'factory short-packed; debit note to follow' })
      .expect(200);
    expect(
      (await h.db.one<{ status: string }>(`SELECT status FROM ctl.exception WHERE id = $1`, [wmsEx!.id]))!
        .status,
    ).toBe('resolved');
  });

  it('cancels a planned shipment and frees its quantity; lifecycle actions are checked', async () => {
    const p = await releasedPo(h, w, [8, 0, 0]);
    const s = await createShipment(h, w, [{ poLineId: p.lines[0]!.id, qty: 8, grossWeightKg: '2' }]);
    const early = await h.http().post(`${LGX}/shipments/${s.id}/depart`).set(w.lc.auth).send({});
    expect(early.status).toBe(409); // planned -> booked first
    const c = await h
      .http()
      .post(`${LGX}/shipments/${s.id}/cancel`)
      .set(w.lc.auth)
      .send({ note: 'factory delay' });
    expect(c.status).toBe(200);
    expect(c.body.status).toBe('cancelled');
    // The released quantity is free again.
    await createShipment(h, w, [{ poLineId: p.lines[0]!.id, qty: 8, grossWeightKg: '2' }]);
    const list = await h.http().get(`${LGX}/shipments?poId=${p.id}`).set(w.lc.auth).expect(200);
    expect(list.body.map((x: { status: string }) => x.status).sort()).toEqual(['cancelled', 'planned']);
  });
});
