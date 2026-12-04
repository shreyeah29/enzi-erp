import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DevService } from '../src/modules/dev/index.js';
import { RequestContext } from '../src/platform/context/request-context.js';
import { Harness } from './support/harness.js';
import { type DevRef, devMasters, devStyle, supplierId } from './support/dev.js';

const h = new Harness();
type User = Awaited<ReturnType<Harness['user']>>;
let merch: User;
let designer: User;
let designer2: User;
let founder: User;
let both: User;
let sourcing: User;
let qc: User;
let ref: DevRef;

beforeAll(async () => {
  await h.start();
  merch = await h.user([{ role: 'MERCHANDISER' }]);
  designer = await h.user([{ role: 'DESIGNER' }]);
  designer2 = await h.user([{ role: 'DESIGNER' }]);
  founder = await h.user([{ role: 'FOUNDER' }]);
  both = await h.user([{ role: 'DESIGNER' }, { role: 'FOUNDER' }]);
  sourcing = await h.user([{ role: 'SOURCING_LEAD' }]);
  qc = await h.user([{ role: 'QC_MANAGER' }]);
  ref = await devMasters(h, merch);
});
afterAll(() => h.stop());

const MEASUREMENTS = {
  points: [
    {
      pomCode: 'WAIST_W',
      description: 'Waist width relaxed',
      toleranceMinusCm: '1',
      tolerancePlusCm: '1',
      grading: { baseSize: 'M', baseValueCm: '34', incrementCm: '2' },
    },
    {
      pomCode: 'INSEAM',
      description: 'Inseam',
      toleranceMinusCm: '0.5',
      tolerancePlusCm: '1.5',
      values: { S: '68', M: '69', L: '70' },
    },
  ],
};

/** A style with a released tech pack (v1); returns the ids. */
async function releasedStyle() {
  const st = await devStyle(h, merch, ref);
  const tp = await h
    .http()
    .post('/api/v1/admin/dev/tech-packs')
    .set(designer.auth)
    .send({ styleId: st.styleId, notes: 'v1' })
    .expect(201);
  await h
    .http()
    .put(`/api/v1/admin/dev/tech-packs/${tp.body.id}/measurements`)
    .set(designer.auth)
    .send(MEASUREMENTS)
    .expect(200);
  await h.http().post(`/api/v1/admin/dev/tech-packs/${tp.body.id}/release`).set(designer.auth).expect(200);
  return { ...st, techPackId: tp.body.id as string };
}

async function receivedSample(styleColourId: string, sampleType = 'pre_production') {
  const s = await h
    .http()
    .post('/api/v1/admin/dev/samples')
    .set(sourcing.auth)
    .send({ styleColourId, supplierId: supplierId(), sampleType, dueOn: '2099-01-01' })
    .expect(201);
  await h
    .http()
    .post(`/api/v1/admin/dev/samples/${s.body.id}/receive`)
    .set(designer.auth)
    .send({})
    .expect(200);
  return s.body as { id: string; sampleNo: string; gatesBulk: boolean };
}

const review = (u: User, id: string, role: string, decision: string, comments?: string) =>
  h.http().post(`/api/v1/admin/dev/samples/${id}/reviews`).set(u.auth).send({ role, decision, comments });

const bulkApproved = async (styleColourId: string) =>
  (
    await h.db.one<{ bulk_approved: boolean }>(`SELECT bulk_approved FROM pim.style_colour WHERE id = $1`, [
      styleColourId,
    ])
  )?.bulk_approved;

describe('tech packs, measurement specs and BOM', () => {
  it('versions tech packs: grading, BOM, release, immutability and supersession', async () => {
    const st = await devStyle(h, merch, ref);
    const tp = await h
      .http()
      .post('/api/v1/admin/dev/tech-packs')
      .set(designer.auth)
      .send({ styleId: st.styleId })
      .expect(201);
    expect(tp.body).toMatchObject({ versionNo: 1, status: 'draft', allowedActions: ['release'] });

    const bad = await h
      .http()
      .put(`/api/v1/admin/dev/tech-packs/${tp.body.id}/measurements`)
      .set(designer.auth)
      .send({ points: [{ ...MEASUREMENTS.points[1], values: { XXL: '72' } }] });
    expect(bad.body.code).toBe('DEV_SIZE_NOT_IN_SCALE');

    const m = await h
      .http()
      .put(`/api/v1/admin/dev/tech-packs/${tp.body.id}/measurements`)
      .set(designer.auth)
      .send(MEASUREMENTS)
      .expect(200);
    expect(m.body.points[0]).toMatchObject({
      pomCode: 'WAIST_W',
      toleranceMinusCm: '1.00',
      values: { S: '32.00', M: '34.00', L: '36.00' },
    });

    const line = await h
      .http()
      .post(`/api/v1/admin/dev/tech-packs/${tp.body.id}/bom`)
      .set(designer.auth)
      .send({ materialId: ref.materialId, placement: 'Body', consumptionPerUnit: '1.15', suppliedBy: 'enzi' })
      .expect(201);
    expect(line.body.uom).toBe('M');
    await h
      .http()
      .post(`/api/v1/admin/dev/tech-packs/${tp.body.id}/bom`)
      .set(designer.auth)
      .send({ materialId: ref.materialId, placement: 'Gusset' }) // [ASM OD-33] consumption optional
      .expect(201);

    // Sourcing and merchandising may view but not edit.
    await h.http().get(`/api/v1/admin/dev/tech-packs/${tp.body.id}`).set(sourcing.auth).expect(200);
    await h.http().post(`/api/v1/admin/dev/tech-packs/${tp.body.id}/release`).set(merch.auth).expect(403);

    await h.http().post(`/api/v1/admin/dev/tech-packs/${tp.body.id}/release`).set(designer.auth).expect(200);
    const locked = await h
      .http()
      .post(`/api/v1/admin/dev/tech-packs/${tp.body.id}/bom`)
      .set(designer.auth)
      .send({ materialId: ref.materialId });
    expect(locked.body.code).toBe('DEV_TECH_PACK_IMMUTABLE');

    const v2 = await h
      .http()
      .post('/api/v1/admin/dev/tech-packs')
      .set(designer.auth)
      .send({ styleId: st.styleId, notes: 'longer inseam' })
      .expect(201);
    expect(v2.body.versionNo).toBe(2);
    expect(v2.body.measurements.points).toHaveLength(2);
    expect(v2.body.bom).toHaveLength(2);
    expect(v2.body.bom[0].materialCode).toMatch(/^FAB-/);
    const dupDraft = await h
      .http()
      .post('/api/v1/admin/dev/tech-packs')
      .set(designer.auth)
      .send({ styleId: st.styleId });
    expect(dupDraft.body.code).toBe('DEV_TECH_PACK_DRAFT_EXISTS');

    await h.http().post(`/api/v1/admin/dev/tech-packs/${v2.body.id}/release`).set(designer.auth).expect(200);
    const hist = await h
      .http()
      .get(`/api/v1/admin/dev/tech-packs?styleId=${st.styleId}`)
      .set(designer.auth)
      .expect(200);
    expect(hist.body.map((t: { versionNo: number; status: string }) => [t.versionNo, t.status])).toEqual([
      [2, 'released'],
      [1, 'superseded'],
    ]);
    const ev = await h.db.query(
      `SELECT 1 FROM intg.outbox_event WHERE event_type = 'dev.tech_pack.released' AND aggregate_id = $1`,
      [v2.body.id],
    );
    expect(ev).toHaveLength(1);
  });

  it('samples need a released tech pack', async () => {
    const st = await devStyle(h, merch, ref);
    const res = await h
      .http()
      .post('/api/v1/admin/dev/samples')
      .set(sourcing.auth)
      .send({ styleColourId: st.styleColourId, supplierId: supplierId(), sampleType: 'proto' });
    expect(res.body.code).toBe('DEV_NO_RELEASED_TECH_PACK');
  });
});

describe('AC-12 measurement outside the per-style, per-POM tolerance is flagged and counted', () => {
  it('DevService returns POM tolerances for a style and size, and evaluation flags and counts', async () => {
    const st = await releasedStyle();
    const sizes = await h.db.query<{ id: string; code: string }>(
      `SELECT id, code FROM pim.size WHERE size_scale_id = $1 ORDER BY sort_order`,
      [ref.scaleId],
    );
    const m = sizes.find((s) => s.code === 'M')!;
    const dev = h.app.get(DevService);
    const tol = await RequestContext.asSystem(() => dev.measurementTolerances(st.styleId, m.id));
    expect(tol.techPackId).toBe(st.techPackId);
    expect(tol.points).toEqual([
      expect.objectContaining({
        pomCode: 'WAIST_W',
        specCm: '34.00',
        toleranceMinusCm: '1.00',
        tolerancePlusCm: '1.00',
      }),
      expect.objectContaining({
        pomCode: 'INSEAM',
        specCm: '69.00',
        toleranceMinusCm: '0.50',
        tolerancePlusCm: '1.50',
      }),
    ]);

    const res = await h
      .http()
      .post('/api/v1/admin/dev/measurements/evaluate')
      .set(qc.auth)
      .send({
        styleId: st.styleId,
        sizeId: m.id,
        measurements: [
          { pomCode: 'WAIST_W', measuredCm: '35' }, // +1.0: on the limit, passes
          { pomCode: 'WAIST_W', measuredCm: '32.9' }, // −1.1: under
          { pomCode: 'INSEAM', measuredCm: '70.4' }, // +1.4: within the asymmetric +1.5
          { pomCode: 'INSEAM', measuredCm: '68.4' }, // −0.6: under the −0.5
        ],
      })
      .expect(200);
    expect(res.body.outOfTolerance).toBe(2);
    expect(res.body.results.map((r: { verdict: string }) => r.verdict)).toEqual([
      'within',
      'under',
      'within',
      'under',
    ]);

    const other = await h.db.one<{ id: string }>(`SELECT id FROM pim.size WHERE code = 'XS' LIMIT 1`);
    await expect(
      RequestContext.asSystem(() => dev.measurementTolerances(st.styleId, other!.id)),
    ).rejects.toMatchObject({ code: 'DEV_SIZE_NOT_IN_SCALE' });
  });
});

describe('two-party sample approval and the bulk-approval gate (AC-07 precondition, DQ 2.6)', () => {
  it('bulk-approves the colourway only after both the designer and the founder approve', async () => {
    const st = await releasedStyle();
    const s = await receivedSample(st.styleColourId);
    expect(s.gatesBulk).toBe(true);

    const d = await review(designer, s.id, 'designer', 'approved').expect(200);
    expect(d.body.status).toBe('under_review');
    expect(d.body.bulkApproved).toBe(false);
    expect(await bulkApproved(st.styleColourId)).toBe(false);

    const backlog = await h
      .http()
      .get('/api/v1/admin/dev/samples/founder-backlog')
      .set(founder.auth)
      .expect(200);
    expect(backlog.body.map((b: { id: string }) => b.id)).toContain(s.id);

    const f = await review(founder, s.id, 'founder', 'approved').expect(200);
    expect(f.body).toMatchObject({ status: 'approved', bulkApproved: true });
    expect(await bulkApproved(st.styleColourId)).toBe(true);
    const sc = await h.db.one<{ bulk_approval_sample_id: string }>(
      `SELECT bulk_approval_sample_id FROM pim.style_colour WHERE id = $1`,
      [st.styleColourId],
    );
    expect(sc!.bulk_approval_sample_id).toBe(s.id);
    const style = await h.http().get(`/api/v1/admin/pim/styles/${st.styleId}`).set(merch.auth);
    expect(style.body.status).toBe('approved');
    const ev = await h.db.query<{ payload: { sampleId: string } }>(
      `SELECT payload FROM intg.outbox_event WHERE event_type = 'dev.style_colour.bulk_approved' AND aggregate_id = $1`,
      [st.styleColourId],
    );
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload.sampleId).toBe(s.id);

    // Closed: no further reviews.
    const again = await review(designer2, s.id, 'designer', 'rejected', 'late change');
    expect(again.body.code).toBe('DEV_SAMPLE_NOT_REVIEWABLE');
  });

  it('the same user cannot make both reviews, even when holding both roles', async () => {
    const st = await releasedStyle();
    const s = await receivedSample(st.styleColourId);
    await review(both, s.id, 'designer', 'approved').expect(200);
    const second = await review(both, s.id, 'founder', 'approved').expect(403);
    expect(second.body.code).toBe('DEV_SAME_REVIEWER');
    expect(await bulkApproved(st.styleColourId)).toBe(false);
    const denied = await h.db.query(
      `SELECT 1 FROM audit.audit_log WHERE subject_id = $1 AND action = 'denied'`,
      [s.id],
    );
    expect(denied.length).toBeGreaterThan(0);

    // A different founder completes the gate.
    await review(founder, s.id, 'founder', 'approved').expect(200);
    expect(await bulkApproved(st.styleColourId)).toBe(true);
  });

  it('enforces the reviewer roles', async () => {
    const st = await releasedStyle();
    const s = await receivedSample(st.styleColourId);
    expect((await review(designer, s.id, 'founder', 'approved').expect(403)).body.code).toBe(
      'DEV_NOT_FOUNDER',
    );
    expect((await review(founder, s.id, 'designer', 'approved').expect(403)).body.code).toBe(
      'DEV_NOT_DESIGNER',
    );
    await review(sourcing, s.id, 'designer', 'approved').expect(403);
    expect((await review(designer, s.id, 'designer', 'rejected').expect(400)).body.code).toBe(
      'COMMENT_REQUIRED',
    );
  });

  it('changes_required keeps the sample open; rejection closes it; a revision sample follows', async () => {
    const st = await releasedStyle();
    const s = await receivedSample(st.styleColourId);
    const c = await review(founder, s.id, 'founder', 'changes_required', 'Raise the waistband 1 cm').expect(
      200,
    );
    expect(c.body.status).toBe('changes_required');
    await review(designer, s.id, 'designer', 'approved').expect(200);
    expect((await h.http().get(`/api/v1/admin/dev/samples/${s.id}`).set(designer.auth)).body.status).toBe(
      'changes_required',
    );
    const r = await review(designer, s.id, 'designer', 'rejected', 'Fabric shade off').expect(200);
    expect(r.body.status).toBe('rejected');
    expect(await bulkApproved(st.styleColourId)).toBe(false);

    const rev = await h
      .http()
      .post('/api/v1/admin/dev/samples')
      .set(designer.auth)
      .send({
        styleColourId: st.styleColourId,
        supplierId: supplierId(),
        sampleType: 'pre_production',
        revisionOfSampleId: s.id,
      })
      .expect(201);
    expect(rev.body.revisionOfSampleId).toBe(s.id);
    await h
      .http()
      .post(`/api/v1/admin/dev/samples/${s.id}/comments`)
      .set(sourcing.auth)
      .send({ body: 'Factory confirmed new shade' })
      .expect(200);
  });

  it('a non-gating sample approved by both does not bulk-approve', async () => {
    const st = await releasedStyle();
    const s = await receivedSample(st.styleColourId, 'fit');
    expect(s.gatesBulk).toBe(false);
    await review(designer, s.id, 'designer', 'approved').expect(200);
    const f = await review(founder, s.id, 'founder', 'approved').expect(200);
    expect(f.body).toMatchObject({ status: 'approved', bulkApproved: false });
    expect(await bulkApproved(st.styleColourId)).toBe(false);
  });

  it('blocks bulk approval when the sampled tech pack was superseded', async () => {
    const st = await releasedStyle();
    const s = await receivedSample(st.styleColourId);
    const v2 = await h
      .http()
      .post('/api/v1/admin/dev/tech-packs')
      .set(designer.auth)
      .send({ styleId: st.styleId })
      .expect(201);
    await h.http().post(`/api/v1/admin/dev/tech-packs/${v2.body.id}/release`).set(designer.auth).expect(200);
    await review(designer, s.id, 'designer', 'approved').expect(200);
    const f = await review(founder, s.id, 'founder', 'approved');
    expect(f.body.code).toBe('DEV_TECH_PACK_NOT_RELEASED');
    expect(await bulkApproved(st.styleColourId)).toBe(false);
  });

  it('the founder can revoke bulk approval before any PO is approved', async () => {
    const st = await releasedStyle();
    const s = await receivedSample(st.styleColourId);
    await review(designer, s.id, 'designer', 'approved').expect(200);
    await review(founder, s.id, 'founder', 'approved').expect(200);
    await h
      .http()
      .post(`/api/v1/admin/dev/style-colours/${st.styleColourId}/revoke-bulk-approval`)
      .set(designer.auth)
      .send({ note: 'x' })
      .expect(403);
    await h
      .http()
      .post(`/api/v1/admin/dev/style-colours/${st.styleColourId}/revoke-bulk-approval`)
      .set(founder.auth)
      .send({ note: 'Fit issue found in wear test' })
      .expect(200);
    expect(await bulkApproved(st.styleColourId)).toBe(false);
  });
});
