import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PoService } from '../src/modules/src/index.js';
import { Harness } from './support/harness.js';
import { fieldKey, issuedPo, photo, qaWorld, type QaPo, type QaWorld } from './support/qa.js';

const h = new Harness();
let q: QaWorld;
const API = '/api/v1/admin/qa';
const FIELD = '/api/v1/field/qa';
type User = QaWorld['insp'];

beforeAll(async () => {
  await h.start();
  q = await qaWorld(h);
});
afterAll(() => h.stop());

async function defaultPlanId(): Promise<string> {
  const r = await h.http().get(`${API}/sampling-plans`).set(q.qcm.auth).expect(200);
  return (r.body as { id: string; code: string }[]).find((p) => p.code === 'AQL4_GII_NORMAL')!.id;
}

/** Plan an inspection in the Field app as `user` (the inspector), with one photo attached. */
async function fieldInspection(
  user: User,
  inspectionType: 'inline' | 'final',
  lines: { poLineId: string; lotQty: number }[],
) {
  const r = await h
    .http()
    .post(`${FIELD}/inspections`)
    .set(user.auth)
    .set(fieldKey())
    .send({ inspectionType, lines, actualProductionSite: 'Main plant, line 3' });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const id = r.body.id as string;
  await h.http().post(`${FIELD}/inspections/${id}/start`).set(user.auth).set(fieldKey()).expect(200);
  await h
    .http()
    .post(`${FIELD}/inspections/${id}/photos`)
    .set(user.auth)
    .set(fieldKey())
    .send({ fileId: await photo(h, user), caption: 'Carton marks' })
    .expect(201);
  return r.body as { id: string; inspectionNo: string; sampleSize: number; codeLetter: string };
}

function submit(user: User, id: string, body: Record<string, unknown>) {
  return h.http().post(`${FIELD}/inspections/${id}/submit`).set(user.auth).set(fieldKey()).send(body);
}

describe('set-up: ISO 2859-1 sampling plans and the defect catalogue', () => {
  it('builds new plans from the seeded ISO tables and rejects untabulated AQLs', async () => {
    const code = `AQL25_${Date.now().toString(36).toUpperCase()}`;
    const p = await h
      .http()
      .post(`${API}/sampling-plans`)
      .set(q.qcm.auth)
      .send({ code, name: 'AQL 2.5 GII', aql: 2.5, inspectionLevel: 'II' })
      .expect(201);
    expect(p.body.bands).toHaveLength(15);
    const j = await h
      .http()
      .get(`${API}/sampling-plans/${p.body.id}/lookup?lotQty=1000`)
      .set(q.insp.auth)
      .expect(200);
    expect(j.body).toMatchObject({ codeLetter: 'J', sampleSize: 80, acceptMajor: 5, rejectMajor: 6 });
    // 100 % inspection when the plan sample exceeds the lot (lot of 4: letter A, n 5 after the arrow).
    const small = await h
      .http()
      .get(`${API}/sampling-plans/${p.body.id}/lookup?lotQty=4`)
      .set(q.qcm.auth)
      .expect(200);
    expect(small.body).toMatchObject({ codeLetter: 'A', planSampleSize: 5, sampleSize: 4, rejectMajor: 1 });

    const bad = await h
      .http()
      .post(`${API}/sampling-plans`)
      .set(q.qcm.auth)
      .send({ code: `${code}X`, name: 'x', aql: 3 });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('QA_AQL_NOT_TABULATED');
    await h
      .http()
      .post(`${API}/sampling-plans`)
      .set(q.insp.auth)
      .send({ code: `${code}Y`, name: 'x', aql: 4 })
      .expect(403);
  });

  it('adds defect types as `defect` reason codes', async () => {
    const code = `ZIP_${Date.now().toString(36).toUpperCase()}`.slice(0, 20);
    const d = await h
      .http()
      .post(`${API}/defect-types`)
      .set(q.qcm.auth)
      .send({ code, name: 'Zip puller missing', defaultClass: 'major' })
      .expect(201);
    expect(d.body.defaultClass).toBe('major');
    const rc = await h.db.one(`SELECT 1 FROM org.reason_code WHERE domain = 'defect' AND code = $1`, [code]);
    expect(rc).toBeTruthy();
    const list = await h.http().get(`${FIELD}/defect-types`).set(q.insp.auth).expect(200);
    expect((list.body as { code: string }[]).map((x) => x.code)).toEqual(
      expect.arrayContaining(['MEASUREMENT', 'STAIN', 'SHARP_OBJECT', code]),
    );
  });
});

describe('AC-11 sample size and accept/reject numbers come from the plan; the result is computed', () => {
  let po: QaPo;
  beforeAll(async () => {
    po = await issuedPo(h, q, ['1000', '300', '100']);
  });

  it('AC-11 a lot of 1,000 at AQL 4.0 General II: code J, sample 80, Ac 7 / Re 8, critical 0', async () => {
    const lk = await h
      .http()
      .get(`${API}/sampling-plans/${await defaultPlanId()}/lookup?lotQty=1000`)
      .set(q.insp.auth)
      .expect(200);
    expect(lk.body).toMatchObject({
      planCode: 'AQL4_GII_NORMAL',
      codeLetter: 'J',
      sampleSize: 80,
      acceptMajor: 7,
      rejectMajor: 8,
      acceptMinor: 7,
      rejectMinor: 8,
      acceptCritical: 0,
    });

    const a = await fieldInspection(q.insp, 'inline', [{ poLineId: po.line.S, lotQty: 1000 }]);
    expect(a).toMatchObject({
      codeLetter: 'J',
      sampleSize: 80,
      acceptMajor: 7,
      rejectMajor: 8,
      result: 'pending',
    });
    // Fewer units than the sample is refused; more is allowed.
    const few = await submit(q.insp, a.id, { sampleInspected: 79 });
    expect(few.status).toBe(422);
    expect(few.body.code).toBe('QA_SAMPLE_TOO_SMALL');
    const pass = await submit(q.insp, a.id, {
      sampleInspected: 100,
      defects: [
        { defectCode: 'STAIN', qty: 4 },
        { defectCode: 'OPEN_SEAM', qty: 3, poLineId: po.line.S },
        { defectCode: 'LOOSE_THREAD', qty: 7 },
      ],
    });
    expect(pass.status, JSON.stringify(pass.body)).toBe(200);
    expect(pass.body).toMatchObject({ majorCount: 7, minorCount: 7, result: 'pass', computedResult: 'pass' });

    // 8 major = reject number -> fail.
    const b = await fieldInspection(q.insp, 'inline', [{ poLineId: po.line.S, lotQty: 1000 }]);
    const fail = await submit(q.insp, b.id, { defects: [{ defectCode: 'HOLE', qty: 8 }] });
    expect(fail.body).toMatchObject({ majorCount: 8, result: 'fail', failedClasses: ['major'] });

    // One critical defect fails (accept_critical 0, OD-36); a minor defect may be re-classed as critical.
    const c = await fieldInspection(q.insp, 'inline', [{ poLineId: po.line.S, lotQty: 1000 }]);
    const crit = await submit(q.insp, c.id, {
      defects: [{ defectCode: 'FABRIC_FLAW', defectClass: 'critical', qty: 1, note: 'mould spot' }],
    });
    expect(crit.body).toMatchObject({
      criticalCount: 1,
      minorCount: 0,
      result: 'fail',
      failedClasses: ['critical'],
    });
  });

  it('requires photo evidence, the inspector to submit, and an Idempotency-Key on Field POSTs', async () => {
    const r = await h
      .http()
      .post(`${FIELD}/inspections`)
      .set(q.insp.auth)
      .send({ inspectionType: 'inline', lines: [{ poLineId: po.line.M, lotQty: 300 }] });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const key = fieldKey();
    const body = { inspectionType: 'inline', lines: [{ poLineId: po.line.M, lotQty: 300 }] };
    const first = await h
      .http()
      .post(`${FIELD}/inspections`)
      .set(q.insp.auth)
      .set(key)
      .send(body)
      .expect(201);
    const replay = await h
      .http()
      .post(`${FIELD}/inspections`)
      .set(q.insp.auth)
      .set(key)
      .send(body)
      .expect(201);
    expect(replay.body.id).toBe(first.body.id);
    expect(first.body).toMatchObject({ codeLetter: 'H', sampleSize: 50, rejectMajor: 6 });

    const noPhoto = await submit(q.insp, first.body.id, {});
    expect(noPhoto.status).toBe(422);
    expect(noPhoto.body.code).toBe('QA_EVIDENCE_REQUIRED');
    // Another inspector cannot touch it in the Field app.
    const other = await h.user([{ role: 'QC_INSPECTOR' }]);
    await submit(other, first.body.id, {}).expect(404);

    // A QC Manager plans an inspection for an inspector; only users with a QC role can be assigned.
    const planned = await h
      .http()
      .post(`${API}/inspections`)
      .set(q.qcm.auth)
      .send({ ...body, inspectorUserId: q.insp.id, inspectorKind: 'per_visit', scheduledOn: '2027-03-01' })
      .expect(201);
    expect(planned.body).toMatchObject({ inspectorUserId: q.insp.id, status: 'planned' });
    const bad = await h
      .http()
      .post(`${API}/inspections`)
      .set(q.qcm.auth)
      .send({ ...body, inspectorUserId: q.w.sm.id });
    expect(bad.body.code).toBe('QA_NOT_AN_INSPECTOR');
    const mine = await h.http().get(`${FIELD}/inspections?status=planned`).set(q.insp.auth).expect(200);
    expect((mine.body as { id: string }[]).map((x) => x.id)).toContain(planned.body.id);
  });
});

describe('AC-12 measurements outside the per-style, per-POM tolerance are flagged and counted (QA side)', () => {
  it('AC-12 checks each piece against the PO line tech pack and counts out-of-tolerance garments as major defects', async () => {
    const po = await issuedPo(h, q, ['100', '300', '100']);
    const insp = await fieldInspection(q.insp, 'inline', [{ poLineId: po.line.M, lotQty: 300 }]);
    // Size M: WAIST_W 34 ±1, INSEAM 69 -0.5/+1.5 (limits inclusive).
    const unknown = await h
      .http()
      .post(`${FIELD}/inspections/${insp.id}/measurements`)
      .set(q.insp.auth)
      .set(fieldKey())
      .send({
        pieces: [{ poLineId: po.line.M, pieceNo: 1, values: [{ pomCode: 'CHEST', measuredCm: '50' }] }],
      });
    expect(unknown.status).toBe(422);
    expect(unknown.body.code).toBe('QA_UNKNOWN_POM');

    const m = await h
      .http()
      .post(`${FIELD}/inspections/${insp.id}/measurements`)
      .set(q.insp.auth)
      .set(fieldKey())
      .send({
        pieces: [
          {
            poLineId: po.line.M,
            pieceNo: 1,
            values: [
              { pomCode: 'WAIST_W', measuredCm: '35' },
              { pomCode: 'INSEAM', measuredCm: '70.5' },
            ],
          },
          {
            poLineId: po.line.M,
            pieceNo: 2,
            values: [
              { pomCode: 'WAIST_W', measuredCm: '35.2' },
              { pomCode: 'INSEAM', measuredCm: '69' },
            ],
          },
          {
            poLineId: po.line.M,
            pieceNo: 3,
            values: [
              { pomCode: 'WAIST_W', measuredCm: 32.5 },
              { pomCode: 'INSEAM', measuredCm: 68.4 },
            ],
          },
        ],
      });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    expect(m.body).toMatchObject({ measurementDefects: 2, majorCount: 2 });
    const flags = (
      m.body.measurements as {
        pieceNo: number;
        pomCode: string;
        withinTolerance: boolean;
        deviationCm: string;
      }[]
    )
      .map((r) => `${r.pieceNo}:${r.pomCode}:${r.withinTolerance}:${r.deviationCm}`)
      .sort();
    expect(flags).toEqual([
      '1:INSEAM:true:1.50',
      '1:WAIST_W:true:1.00',
      '2:INSEAM:true:0.00',
      '2:WAIST_W:false:1.20',
      '3:INSEAM:false:-0.60',
      '3:WAIST_W:false:-1.50',
    ]);
    // H band (281-500): n 50, Re 6 -> 2 major still passes.
    const s = await submit(q.insp, insp.id, {});
    expect(s.body).toMatchObject({ result: 'pass', majorCount: 2, measurementDefects: 2 });
    const pareto = await h.http().get(`${API}/reports/defect-pareto`).set(q.qcm.auth).expect(200);
    expect((pareto.body as { code: string }[]).map((x) => x.code)).toContain('MEASUREMENT');
  });
});

describe('AC-13 failed inspections raise an owned exception; rework needs a QC Manager re-inspection', () => {
  it('AC-13 exception with owner and deadline; rework -> re-inspection by a QC Manager -> release', async () => {
    const po = await issuedPo(h, q, ['100', '100', '100']);
    const insp = await fieldInspection(q.insp, 'final', [
      { poLineId: po.line.S, lotQty: 100 },
      { poLineId: po.line.M, lotQty: 100 },
    ]);
    expect(insp).toMatchObject({ codeLetter: 'G', sampleSize: 32 });
    const failed = await submit(q.insp, insp.id, { defects: [{ defectCode: 'SHARP_OBJECT', qty: 1 }] });
    expect(failed.body.result).toBe('fail');

    const ex = await h.db.one<{
      owner_user_id: string;
      deadline_at: Date;
      status: string;
      owner_has_qcm: boolean;
    }>(
      `SELECT e.owner_user_id, e.deadline_at, e.status,
         EXISTS (SELECT 1 FROM iam.role_assignment ra JOIN iam.role r ON r.id = ra.role_id
                 WHERE ra.user_id = e.owner_user_id AND r.code = 'QC_MANAGER') AS owner_has_qcm
       FROM ctl.exception e WHERE e.exception_type = 'failed_inspection' AND e.source_id = $1`,
      [insp.id],
    );
    expect(ex).toBeTruthy();
    expect(ex!.status).toBe('open');
    expect(ex!.owner_has_qcm).toBe(true);
    expect(ex!.deadline_at.getTime()).toBeGreaterThan(Date.now() + 47 * 3600_000);

    // Not releasable; the inspector cannot override, release or dispose.
    const rel = await h.http().post(`${API}/inspections/${insp.id}/release`).set(q.qcm.auth).send({});
    expect(rel.body.code).toBe('QA_NOT_PASSED');
    await h
      .http()
      .post(`${API}/inspections/${insp.id}/override-result`)
      .set(q.insp.auth)
      .send({ result: 'pass', reason: 'looks fine' })
      .expect(403);
    await h
      .http()
      .post(`${API}/inspections/${insp.id}/dispose`)
      .set(q.insp.auth)
      .send({ outcome: 'rework' })
      .expect(403);

    // Re-inspection only after a rework disposition.
    const early = await h.http().post(`${API}/inspections/${insp.id}/re-inspect`).set(q.qcm.auth).send({});
    expect(early.body.code).toBe('QA_REWORK_REQUIRED');
    const disp = await h
      .http()
      .post(`${API}/inspections/${insp.id}/dispose`)
      .set(q.qcm.auth)
      .send({ outcome: 'rework', note: 'Factory to re-check every carton' })
      .expect(200);
    expect(disp.body).toMatchObject({
      status: 'closed',
      disposition: { outcome: 'rework', status: 'decided' },
    });
    const backlog = await h.http().get(`${API}/reports/re-inspection-backlog`).set(q.qcm.auth).expect(200);
    expect((backlog.body as { id: string }[]).map((x) => x.id)).toContain(insp.id);

    // The re-inspector must be a QC Manager.
    const notMgr = await h
      .http()
      .post(`${API}/inspections/${insp.id}/re-inspect`)
      .set(q.qcm.auth)
      .send({ inspectorUserId: q.insp.id });
    expect(notMgr.status).toBe(422);
    expect(notMgr.body.code).toBe('QA_REINSPECTION_NEEDS_QC_MANAGER');
    const re = await h
      .http()
      .post(`${API}/inspections/${insp.id}/re-inspect`)
      .set(q.qcm.auth)
      .send({ scheduledOn: '2027-04-01' })
      .expect(201);
    expect(re.body).toMatchObject({
      inspectionType: 're_inspection',
      parentInspectionId: insp.id,
      inspectorUserId: q.qcm.id,
      lotQty: 200,
    });
    expect(re.body.lots).toHaveLength(2);
    // The QC Inspector cannot perform it.
    await submit(q.insp, re.body.id, {}).expect(404);
    await h
      .http()
      .post(`${API}/inspections/${re.body.id}/photos`)
      .set(q.qcm.auth)
      .send({ fileId: await photo(h, q.qcm) })
      .expect(201);
    const passed = await h
      .http()
      .post(`${API}/inspections/${re.body.id}/submit`)
      .set(q.qcm.auth)
      .send({})
      .expect(200);
    expect(passed.body.result).toBe('pass');
    const resolved = await h.db.one<{ status: string }>(
      `SELECT status FROM ctl.exception WHERE exception_type = 'failed_inspection' AND source_id = $1`,
      [insp.id],
    );
    expect(resolved!.status).toBe('resolved');

    // The passed re-inspection of a final inspection releases quantity.
    const out = await h
      .http()
      .post(`${API}/inspections/${re.body.id}/release`)
      .set(q.qcm.auth)
      .send({})
      .expect(200);
    expect(out.body.status).toBe('closed');
    await h.drainEvents();
    expect((await h.app.get(PoService).releasedQty(po.line.M)).qtyReleased).toBe('100.000');
  });

  it('special use is refused while SPECIAL_USE_FAILED_GOODS is inactive (OD-34); overrides are audited', async () => {
    const po = await issuedPo(h, q, ['100', '100', '100']);
    const insp = await fieldInspection(q.insp, 'final', [{ poLineId: po.line.L, lotQty: 100 }]);
    await submit(q.insp, insp.id, { defects: [{ defectCode: 'PRINT_DEFECT', qty: 6 }] }).expect(200);
    const su = await h
      .http()
      .post(`${API}/inspections/${insp.id}/dispose`)
      .set(q.qcm.auth)
      .send({ outcome: 'special_use', note: 'Sell as seconds' });
    expect(su.status).toBe(422);
    expect(su.body.code).toBe('APPROVAL_POLICY_DISABLED');

    // A QC Manager who did not inspect overrides to pass with a reason: audited, exception resolved, releasable.
    const ov = await h
      .http()
      .post(`${API}/inspections/${insp.id}/override-result`)
      .set(q.qcm2.auth)
      .send({ result: 'pass', reason: 'Print shade within approved lab-dip band' })
      .expect(200);
    expect(ov.body).toMatchObject({ result: 'pass', computedResult: 'fail', resultOverriddenBy: q.qcm2.id });
    const audit = await h.db.one(
      `SELECT 1 FROM audit.audit_log WHERE subject_type = 'qa.inspection' AND subject_id = $1 AND after->>'overrideReason' IS NOT NULL`,
      [insp.id],
    );
    expect(audit).toBeTruthy();
    const ex = await h.db.one<{ status: string }>(
      `SELECT status FROM ctl.exception WHERE exception_type = 'failed_inspection' AND source_id = $1`,
      [insp.id],
    );
    expect(ex!.status).toBe('resolved');
  });
});

describe('AC-14 shipment cannot exceed the quantity released by a passed final inspection', () => {
  it('AC-14 qa.lot.released records released quantity in SRC and assertShippable stops anything beyond it', async () => {
    const po = await issuedPo(h, q, ['100', '100', '100']);
    const svc = h.app.get(PoService);
    // Nothing released yet: nothing can ship.
    await expect(svc.assertShippable([{ poLineId: po.line.L, qty: '1' }])).rejects.toMatchObject({
      code: 'SRC_SHIP_EXCEEDS_RELEASED',
    });
    const insp = await fieldInspection(q.insp, 'final', [{ poLineId: po.line.L, lotQty: 90 }]);
    // Lot 90: code E, n 13, Ac 1 / Re 2.
    const s = await submit(q.insp, insp.id, { defects: [{ defectCode: 'PACKING', qty: 1 }] });
    expect(s.body).toMatchObject({ codeLetter: 'E', sampleSize: 13, result: 'pass' });

    // The inspector cannot release; a QC Manager releases no more than the lot.
    await h
      .http()
      .post(`${API}/inspections/${insp.id}/release`)
      .set(q.insp.auth)
      .send({ lines: [{ poLineId: po.line.L, qty: 80 }] })
      .expect(403);
    const over = await h
      .http()
      .post(`${API}/inspections/${insp.id}/release`)
      .set(q.qcm.auth)
      .send({ lines: [{ poLineId: po.line.L, qty: 91 }] });
    expect(over.body.code).toBe('QA_RELEASE_EXCEEDS_LOT');

    const rel = await h
      .http()
      .post(`${API}/inspections/${insp.id}/release`)
      .set(q.qcm.auth)
      .send({ lines: [{ poLineId: po.line.L, qty: 80 }] })
      .expect(200);
    expect(rel.body).toMatchObject({ status: 'closed', releasedBy: q.qcm.id });
    expect(rel.body.lots[0]).toMatchObject({ lotQty: 90, releasedQty: 80 });
    const ev = await h.db.one<{ payload: { lotId: string; lines: { poLineId: string; qty: string }[] } }>(
      `SELECT payload FROM intg.outbox_event WHERE event_type = 'qa.lot.released' AND aggregate_id = $1`,
      [insp.id],
    );
    expect(ev!.payload).toMatchObject({ lotId: insp.id, lines: [{ poLineId: po.line.L, qty: '80' }] });
    await h.drainEvents();

    expect((await svc.releasedQty(po.line.L)).shippable).toBe('80.000');
    await expect(svc.assertShippable([{ poLineId: po.line.L, qty: '81' }])).rejects.toMatchObject({
      code: 'SRC_SHIP_EXCEEDS_RELEASED',
    });
    await expect(
      svc.assertShippable([
        { poLineId: po.line.L, qty: '50' },
        { poLineId: po.line.L, qty: '31' },
      ]),
    ).rejects.toMatchObject({ code: 'SRC_SHIP_EXCEEDS_RELEASED' });
    await expect(svc.assertShippable([{ poLineId: po.line.L, qty: '80' }])).resolves.toBeUndefined();
    // Another line of the PO was never inspected: still blocked.
    await expect(svc.assertShippable([{ poLineId: po.line.S, qty: '1' }])).rejects.toMatchObject({
      code: 'SRC_SHIP_EXCEEDS_RELEASED',
    });
    // Released once only.
    const again = await h.http().post(`${API}/inspections/${insp.id}/release`).set(q.qcm.auth).send({});
    expect(again.body.code).toBe('QA_NOT_RELEASABLE');

    const rate = await h.http().get(`${API}/reports/pass-rate`).set(q.w.sm.auth).expect(200);
    expect(Array.isArray(rate.body)).toBe(true);
  });
});

describe('Field measurement grid', () => {
  it('AC-12 returns the points of measure and tolerances of the inspection lines (released tech pack, per size)', async () => {
    const po = await issuedPo(h, q, ['100', '200', '100']);
    const insp = await fieldInspection(q.insp, 'inline', [
      { poLineId: po.line.M, lotQty: 200 },
      { poLineId: po.line.L, lotQty: 100 },
    ]);
    const r = await h
      .http()
      .get(`${FIELD}/inspections/${insp.id}/measurement-spec`)
      .set(q.insp.auth)
      .expect(200);
    const lines = r.body.lines as {
      poLineId: string;
      techPackId: string;
      points: Record<string, string>[];
    }[];
    expect(lines).toHaveLength(2);
    const m = lines.find((l) => l.poLineId === po.line.M)!;
    const l = lines.find((x) => x.poLineId === po.line.L)!;
    expect(m.techPackId).toBeTruthy();
    expect(m.points.map((p) => p.pomCode)).toEqual(['WAIST_W', 'INSEAM']);
    const num = (v: string | undefined) => Number(v);
    const waistM = m.points.find((p) => p.pomCode === 'WAIST_W')!;
    expect([num(waistM.specCm), num(waistM.toleranceMinusCm), num(waistM.tolerancePlusCm)]).toEqual([
      34, 1, 1,
    ]);
    expect(num(l.points.find((p) => p.pomCode === 'WAIST_W')!.specCm)).toBe(36);
    expect(num(l.points.find((p) => p.pomCode === 'INSEAM')!.specCm)).toBe(70);
    // Another inspector does not see the inspection.
    const other = await h.user([{ role: 'QC_INSPECTOR' }]);
    await h.http().get(`${FIELD}/inspections/${insp.id}/measurement-spec`).set(other.auth).expect(404);
  });
});
