import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StockService } from '../src/modules/inv/index.js';
import { RequestContext } from '../src/platform/context/request-context.js';
import { OutboxService } from '../src/platform/outbox/outbox.service.js';
import { Harness } from './support/harness.js';
import { storedFile } from './support/hr.js';
import { approvedPo, contract, decide, prdWorld, type PrdWorld } from './support/prd.js';
import { inDays } from './support/src.js';

const h = new Harness();
let w: PrdWorld;
const API = '/api/v1/admin/prd';
const FIELD = '/api/v1/field/prd';

beforeAll(async () => {
  await h.start();
  w = await prdWorld(h);
});
afterAll(() => h.stop());

function fieldProgress(poId: string, body: Record<string, unknown>, user = w.coord) {
  return h
    .http()
    .post(`${FIELD}/orders/${poId}/updates`)
    .set(user.auth)
    .set('Idempotency-Key', randomUUID())
    .send(body);
}

function progress(poId: string, body: Record<string, unknown>, user = w.coord) {
  return h.http().post(`${API}/purchase-orders/${poId}/progress-updates`).set(user.auth).send(body);
}

const count = async (sql: string, params: unknown[]) =>
  (await h.db.one<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params))!.n;

describe('milestones from src.po.approved', () => {
  it('plans the OD-19 stages back from the ex-factory date and moves the PO into production on the first update', async () => {
    const exf = inDays(60);
    const po = await approvedPo(h, w, { exFactoryDate: exf, graceDays: 5 });
    const d = await h.http().get(`${API}/purchase-orders/${po.id}`).set(w.coord.auth).expect(200);
    expect(d.body.status).toBe('planned');
    expect(d.body.lateAfter).toBe(inDays(65));
    expect(d.body.milestones.map((m: { code: string }) => m.code)).toEqual([
      'FG_FABRIC_IN',
      'FG_CUTTING',
      'FG_SEWING',
      'FG_FINISHING',
      'FG_PACKING',
      'FG_FINAL_INSPECTION',
      'FG_EX_FACTORY',
    ]);
    const plan = Object.fromEntries(
      d.body.milestones.map((m: { code: string; plannedDate: string }) => [m.code, m.plannedDate]),
    );
    expect(plan.FG_FABRIC_IN).toBe(inDays(15));
    expect(plan.FG_SEWING).toBe(inDays(39));
    expect(plan.FG_EX_FACTORY).toBe(exf);

    // Re-delivery of the event does not duplicate anything.
    expect(await count('prd.order_milestone WHERE po_id = $1', [po.id])).toBe(7);

    const r = await progress(po.id, {
      milestoneCode: 'FG_FABRIC_IN',
      reportDate: inDays(0),
      milestoneDone: true,
      forecastExFactoryDate: exf,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.milestone.status).toBe('done');
    expect(r.body.order.status).toBe('in_production');
    expect(r.body.delay).toBeNull();
    const src = await h.http().get(`/api/v1/admin/src/purchase-orders/${po.id}`).set(w.sm.auth).expect(200);
    expect(src.body.status).toBe('in_production');
    expect(
      await count(`intg.outbox_event WHERE event_type = 'prd.milestone.updated' AND payload->>'poId' = $1`, [
        po.id,
      ]),
    ).toBe(1);

    // Board view lists it with milestones.
    const board = await h
      .http()
      .get(`${API}/orders?supplierId=${w.supplierId}&limit=500`)
      .set(w.lead.auth)
      .expect(200);
    const row = board.body.find((o: { poId: string }) => o.poId === po.id);
    expect(row.milestones).toHaveLength(7);
  });

  it('re-plans open milestones when the PO ex-factory date is amended', async () => {
    const po = await approvedPo(h, w, { exFactoryDate: inDays(50) });
    const am = await h
      .http()
      .post(`/api/v1/admin/src/purchase-orders/${po.id}/amend`)
      .set(w.sm.auth)
      .send({
        reasonCode: 'SUPPLIER_REQUEST',
        note: 'Factory asked for 10 more days',
        exFactoryDate: inDays(60),
      });
    expect(am.status, JSON.stringify(am.body)).toBe(200);
    const pending = await h.db.one<{ approval_request_id: string | null }>(
      `SELECT approval_request_id FROM src.po_revision WHERE po_id = $1 AND status = 'pending_approval'`,
      [po.id],
    );
    if (pending?.approval_request_id) await decide(h, w, pending.approval_request_id);
    await h.drainEvents();
    const d = await h.http().get(`${API}/purchase-orders/${po.id}`).set(w.coord.auth).expect(200);
    expect(d.body.exFactoryDate).toBe(inDays(60));
    const exm = d.body.milestones.find((m: { code: string }) => m.code === 'FG_EX_FACTORY');
    expect(exm.plannedDate).toBe(inDays(60));
  });
});

describe('AC-15 delay detection, late-PO exception, Sourcing Lead notification and penalty', () => {
  it('a progress update with a forecast past ex-factory + grace creates a delay, a late_po exception, a notification and a computed penalty', async () => {
    // Contract: 0.5% of PO value per day late, capped at 10%; grace 3 days (PO inherits the contract grace).
    const contractId = await contract(h, w, { basis: 'per_day', ratePct: '0.5', capPct: '10', graceDays: 3 });
    const exf = inDays(30);
    const po = await approvedPo(h, w, { exFactoryDate: exf, contractId });

    // Within ex-factory + grace: no delay.
    const ok = await fieldProgress(po.id, {
      milestoneCode: 'FG_CUTTING',
      reportDate: inDays(0),
      qtyCompleted: 120,
      forecastExFactoryDate: inDays(33),
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.delay).toBeNull();

    // Field update from the factory visit with the factory report and a photo: forecast 5 days past ex-factory + grace.
    const upload = await h
      .http()
      .post(`${FIELD}/files`)
      .set(w.coord.auth)
      .set('Idempotency-Key', randomUUID())
      .send({ originalName: 'line-photo.jpg', mimeType: 'image/jpeg', sizeBytes: 1234 })
      .expect(201);
    expect(upload.body.uploadUrl).toBeTruthy();
    const report = await storedFile(h);
    const photo = await storedFile(h);
    const r = await fieldProgress(po.id, {
      milestoneCode: 'FG_SEWING',
      reportDate: inDays(0),
      qtyCompleted: 150,
      forecastDate: inDays(25),
      forecastExFactoryDate: inDays(38),
      remarks: 'Sewing line short of operators',
      reportFileIds: [report],
      photoFileIds: [photo],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const delay = r.body.delay;
    expect(delay).toMatchObject({
      status: 'open',
      daysLate: 5,
      lateAfter: inDays(33),
      forecastExFactoryDate: inDays(38),
      penaltyStatus: 'calculated',
      penaltyBasisAmount: '3000.0000',
      penaltyAmount: '75.0000', // 3,000 x 0.5% x 5 days
      contractId,
    });
    expect(delay.penaltyCurrency).toBe('USD');

    // late_po exception in CTL, linked to the delay.
    const ex = await h.db.one<{ id: string; exception_type: string; status: string }>(
      `SELECT id, exception_type, status FROM ctl.exception WHERE source_type = 'prd.delay' AND source_id = $1`,
      [delay.id],
    );
    expect(ex).toMatchObject({ exception_type: 'late_po', status: 'open' });
    expect(delay.exceptionId).toBe(ex!.id);

    // prd.order.delayed event and the Sourcing Lead's message.
    expect(
      await count(`intg.outbox_event WHERE event_type = 'prd.order.delayed' AND aggregate_id = $1`, [
        delay.id,
      ]),
    ).toBe(1);
    const msg = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM msg.message m JOIN msg.template t ON t.id = m.template_id
       WHERE t.code = 'PRD_ORDER_DELAYED' AND m.related_id = $1 AND m.user_id = $2`,
      [delay.id, w.lead.id],
    );
    expect(msg!.n).toBe(1);

    // The progress update keeps its factory report and photo.
    const d = await h.http().get(`${API}/purchase-orders/${po.id}`).set(w.coord.auth).expect(200);
    const upd = d.body.progressUpdates.find((u: { id: string }) => u.id === r.body.progressUpdate.id);
    expect(upd.source).toBe('field');
    expect(upd.attachments.map((a: { purpose: string }) => a.purpose).sort()).toEqual([
      'factory_report',
      'other',
    ]);
    expect(d.body.openDelay.id).toBe(delay.id);
    expect(d.body.forecastExFactoryDate).toBe(inDays(38));

    // A later forecast revises the same delay: no second delay, exception or event.
    const r2 = await progress(po.id, {
      milestoneCode: 'FG_SEWING',
      reportDate: inDays(0),
      qtyCompleted: 220,
      forecastExFactoryDate: inDays(41),
    });
    expect(r2.status).toBe(201);
    expect(r2.body.delay).toMatchObject({ id: delay.id, daysLate: 8, penaltyAmount: '120.0000' });
    expect(await count(`prd.delay WHERE po_id = $1`, [po.id])).toBe(1);
    expect(await count(`ctl.exception WHERE exception_type = 'late_po' AND source_id = $1`, [delay.id])).toBe(
      1,
    );
    expect(
      await count(`intg.outbox_event WHERE event_type = 'prd.order.delayed' AND payload->>'poId' = $1`, [
        po.id,
      ]),
    ).toBe(1);

    // Visible in the late-orders report.
    const late = await h.http().get(`${API}/reports/late-orders`).set(w.lead.auth).expect(200);
    expect(late.body.some((x: { id: string }) => x.id === delay.id)).toBe(true);
  });

  it('caps the penalty, confirms it after the actual ex-factory date, and closes the delay with a reason', async () => {
    // Per week 5%, cap 10%, grace 0. Ex-factory was 30 days ago; goods left the factory 9 days ago => 21 days late.
    const contractId = await contract(h, w, { basis: 'per_week', ratePct: '5', capPct: '10', graceDays: 0 });
    const po = await approvedPo(h, w, { exFactoryDate: inDays(-30), contractId });
    const r = await progress(po.id, {
      milestoneCode: 'FG_SEWING',
      reportDate: inDays(-12),
      forecastExFactoryDate: inDays(-10),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const id = r.body.delay.id as string;
    expect(r.body.delay).toMatchObject({ daysLate: 20, penaltyUnits: 3, penaltyAmount: '300.0000' }); // capped 10%

    // Not final yet: confirmation waits for the actual ex-factory date.
    const early = await h.http().post(`${API}/delays/${id}/confirm-penalty`).set(w.sm.auth).send({});
    expect(early.status).toBe(422);
    expect(early.body.code).toBe('PRD_PENALTY_NOT_FINAL');

    const done = await progress(po.id, {
      milestoneCode: 'FG_EX_FACTORY',
      reportDate: inDays(-9),
      milestoneDone: true,
    });
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(done.body.order).toMatchObject({ status: 'ex_factory', actualExFactoryDate: inDays(-9) });
    expect(done.body.delay).toMatchObject({ id, daysLate: 21, actualExFactoryDate: inDays(-9) });

    // Only the Sourcing Manager confirms (the coordinator cannot).
    await h.http().post(`${API}/delays/${id}/confirm-penalty`).set(w.coord.auth).send({}).expect(403);
    const conf = await h
      .http()
      .post(`${API}/delays/${id}/confirm-penalty`)
      .set(w.sm.auth)
      .send({ note: 'Per contract' })
      .expect(200);
    expect(conf.body.penaltyStatus).toBe('confirmed');
    const ev = await h.db.one<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM intg.outbox_event WHERE event_type = 'prd.penalty.confirmed' AND aggregate_id = $1`,
      [id],
    );
    expect(ev!.payload).toMatchObject({ amount: '300.0000', currency: 'USD', supplierId: w.supplierId });

    // Close: reason code is mandatory.
    const noReason = await h.http().post(`${API}/delays/${id}/close`).set(w.coord.auth);
    expect(noReason.body.code).toBe('PRD_DELAY_REASON_REQUIRED');
    await h
      .http()
      .post(`${API}/delays/${id}/reason`)
      .set(w.coord.auth)
      .send({ reasonCode: 'CAPACITY', note: 'Line moved to another buyer' })
      .expect(200);
    const closed = await h.http().post(`${API}/delays/${id}/close`).set(w.coord.auth).expect(200);
    expect(closed.body).toMatchObject({ status: 'closed', reasonCode: 'CAPACITY' });
    const ex = await h.db.one<{ status: string }>(
      `SELECT status FROM ctl.exception WHERE source_type = 'prd.delay' AND source_id = $1`,
      [id],
    );
    expect(ex!.status).toBe('resolved');

    const bySupplier = await h.http().get(`${API}/reports/penalties-by-supplier`).set(w.sm.auth).expect(200);
    const s = bySupplier.body.find((x: { supplierId: string }) => x.supplierId === w.supplierId);
    expect(Number(s.confirmed)).toBeGreaterThanOrEqual(300);
  });

  it('a PO without a contract gets a delay with a warning and no penalty; waiving is not offered', async () => {
    const po = await approvedPo(h, w, { exFactoryDate: inDays(20), graceDays: 2 });
    const r = await progress(po.id, {
      milestoneCode: 'FG_CUTTING',
      reportDate: inDays(0),
      forecastExFactoryDate: inDays(30),
    });
    expect(r.body.delay).toMatchObject({
      daysLate: 8,
      penaltyStatus: 'not_applicable',
      penaltyAmount: null,
      penaltyWarning: 'The PO has no contract; no penalty is calculated',
    });
    const waive = await h
      .http()
      .post(`${API}/delays/${r.body.delay.id}/waive`)
      .set(w.sm.auth)
      .send({ note: 'n/a' });
    expect(waive.status).toBe(422);
  });
});

describe('progress update rules and permissions', () => {
  it('needs the progress permission, an Idempotency-Key on Field, a known milestone and no future dates', async () => {
    const po = await approvedPo(h, w, { exFactoryDate: inDays(40) });
    await progress(po.id, { milestoneCode: 'FG_CUTTING', reportDate: inDays(0) }, w.merch).expect(403);
    const noKey = await h
      .http()
      .post(`${FIELD}/orders/${po.id}/updates`)
      .set(w.coord.auth)
      .send({ milestoneCode: 'FG_CUTTING', reportDate: inDays(0) });
    expect(noKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const unknown = await progress(po.id, { milestoneCode: 'NOPE', reportDate: inDays(0) });
    expect(unknown.body.code).toBe('PRD_MILESTONE_UNKNOWN');
    const future = await progress(po.id, { milestoneCode: 'FG_CUTTING', reportDate: inDays(2) });
    expect(future.body.code).toBe('PRD_DATE_IN_FUTURE');

    // Same Idempotency-Key replays the first result.
    const key = randomUUID();
    const body = { milestoneCode: 'FG_CUTTING', reportDate: inDays(0), qtyCompleted: 10 };
    const a = await h
      .http()
      .post(`${FIELD}/orders/${po.id}/updates`)
      .set(w.coord.auth)
      .set('Idempotency-Key', key)
      .send(body)
      .expect(201);
    const b = await h
      .http()
      .post(`${FIELD}/orders/${po.id}/updates`)
      .set(w.coord.auth)
      .set('Idempotency-Key', key)
      .send(body);
    expect(b.body.progressUpdate.id).toBe(a.body.progressUpdate.id);
    expect(await count('prd.progress_update WHERE po_id = $1', [po.id])).toBe(1);
  });
});

describe('overdue milestone job', () => {
  it('flags milestones past their planned date as late and tells the Production Coordinator', async () => {
    const po = await approvedPo(h, w, { exFactoryDate: inDays(20) }); // fabric-in planned 25 days ago, cutting 15
    await progress(po.id, {
      milestoneCode: 'FG_FABRIC_IN',
      reportDate: inDays(0),
      milestoneDone: true,
    }).expect(201);
    await h.runJob('prd.overdue_milestones');
    const ms = await h.db.query<{ code: string; status: string }>(
      `SELECT t.code, m.status FROM prd.order_milestone m JOIN prd.milestone_template t ON t.id = m.milestone_template_id
       WHERE m.po_id = $1 ORDER BY m.seq`,
      [po.id],
    );
    const st = Object.fromEntries(ms.map((m) => [m.code, m.status]));
    expect(st).toMatchObject({
      FG_FABRIC_IN: 'done',
      FG_CUTTING: 'late',
      FG_SEWING: 'late',
      FG_FINISHING: 'pending',
    });
    const msg = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM msg.message m JOIN msg.template t ON t.id = m.template_id
       WHERE t.code = 'PRD_MILESTONES_OVERDUE' AND m.related_id = $1 AND m.user_id = $2`,
      [po.id, w.coord.id],
    );
    expect(msg!.n).toBe(1);
    await h.runJob('prd.overdue_milestones'); // already flagged: no second message
    const again = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM msg.message m WHERE m.related_id = $1 AND m.user_id = $2`,
      [po.id, w.coord.id],
    );
    expect(again!.n).toBe(1);

    // A late milestone can still be completed.
    const done = await progress(po.id, {
      milestoneCode: 'FG_CUTTING',
      reportDate: inDays(0),
      milestoneDone: true,
    });
    expect(done.body.milestone.status).toBe('done');
  });

  it('qa.inspection.completed (final, pass) completes the final-inspection milestone', async () => {
    const po = await approvedPo(h, w, { exFactoryDate: inDays(10) });
    await RequestContext.asSystem(() =>
      h.app.get(OutboxService).publish('qa.inspection.completed', 'qa.inspection', randomUUID(), {
        result: 'pass',
        inspectionType: 'final',
        poId: po.id,
        completedOn: inDays(0),
      }),
    );
    await h.drainEvents();
    const ms = await h.db.one<{ status: string; actual_date: string }>(
      `SELECT m.status, m.actual_date FROM prd.order_milestone m JOIN prd.milestone_template t ON t.id = m.milestone_template_id
       WHERE m.po_id = $1 AND t.code = 'FG_FINAL_INSPECTION'`,
      [po.id],
    );
    expect(ms).toEqual({ status: 'done', actual_date: inDays(0) });
  });
});

describe('material supply to the factory', () => {
  it('issues fabric to the supplier site, records consumption and shows the balance left at the factory', async () => {
    const po = await approvedPo(h, w, { exFactoryDate: inDays(45) });
    // 120 m of fabric owned by ENZI India at the warehouse.
    await RequestContext.asSystem(() =>
      h.app.get(StockService).post({
        movementType: 'adjustment_gain',
        materialId: w.materialId,
        locationId: w.fx.locations.wh,
        stockStatus: 'available',
        qty: 120,
        unitCost: '3.2',
        sourceType: 'test.seed',
        sourceId: randomUUID(),
      }),
    );
    const wrong = await h
      .http()
      .post(`${API}/material-issues`)
      .set(w.coord.auth)
      .send({
        poId: po.id,
        fromLocationId: w.fx.locations.wh,
        toLocationId: w.fx.locations.mum,
        lines: [{ materialId: w.materialId, qty: '10', uom: 'M' }],
      });
    expect(wrong.body.code).toBe('PRD_ISSUE_TO_WRONG_SITE');

    const draft = await h
      .http()
      .post(`${API}/material-issues`)
      .set(w.coord.auth)
      .send({
        poId: po.id,
        fromLocationId: w.fx.locations.wh,
        toLocationId: w.siteLocationId,
        lines: [{ materialId: w.materialId, qty: '2', uom: 'ROLL' }], // 2 rolls = 100 m
      });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    expect(draft.body.lines[0]).toMatchObject({ qtyBase: '100.000', baseUom: 'M' });
    const iss = await h.http().post(`${API}/material-issues/${draft.body.id}/issue`).set(w.coord.auth);
    expect(iss.status, JSON.stringify(iss.body)).toBe(200);
    expect(iss.body.status).toBe('issued');
    expect(iss.body.issueNo).toMatch(/^MI/);

    const bal = async (locationId: string) =>
      (await h.db.one<{ q: string }>(
        `SELECT coalesce(sum(qty_on_hand), 0)::text AS q FROM inv.stock_balance WHERE material_id = $1 AND location_id = $2`,
        [w.materialId, locationId],
      ))!.q;
    expect(Number(await bal(w.fx.locations.wh))).toBe(20);
    expect(Number(await bal(w.siteLocationId))).toBe(100);
    expect(
      await count(
        `inv.stock_movement WHERE source_type = 'prd.material_issue' AND source_id = $1 AND movement_type = 'issue_to_factory'`,
        [draft.body.id],
      ),
    ).toBe(2);

    const used = await h
      .http()
      .post(`${API}/material-consumptions`)
      .set(w.coord.auth)
      .send({
        poId: po.id,
        materialId: w.materialId,
        qtyConsumed: '70',
        qtyWasted: '5',
        uom: 'M',
        reportedOn: inDays(0),
      });
    expect(used.status, JSON.stringify(used.body)).toBe(201);
    expect(Number(await bal(w.siteLocationId))).toBe(25);
    const over = await h
      .http()
      .post(`${API}/material-consumptions`)
      .set(w.coord.auth)
      .send({ poId: po.id, materialId: w.materialId, qtyConsumed: '30', uom: 'M', reportedOn: inDays(0) });
    expect(over.body.code).toBe('PRD_CONSUMPTION_EXCEEDS_ISSUED');

    const report = await h
      .http()
      .get(`${API}/reports/factory-material-balances?poId=${po.id}`)
      .set(w.sm.auth)
      .expect(200);
    expect(report.body).toHaveLength(1);
    expect(report.body[0]).toMatchObject({ materialId: w.materialId, uom: 'M' });
    expect(Number(report.body[0].qtyBalance)).toBe(25);

    // Issued documents cannot be cancelled.
    const c = await h.http().post(`${API}/material-issues/${draft.body.id}/cancel`).set(w.coord.auth);
    expect(c.status).toBe(422);
  });
});
