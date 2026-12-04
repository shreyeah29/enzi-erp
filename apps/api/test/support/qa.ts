import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { type Harness } from './harness.js';
import { approveBulk, inDays, srcWorld, styleColour, type SrcWorld } from './src.js';

type User = Awaited<ReturnType<Harness['user']>>;

export interface QaWorld {
  w: SrcWorld;
  /** QC Managers (two, so one can override the other's inspection). */
  qcm: User;
  qcm2: User;
  /** A QC Inspector. */
  insp: User;
}

export async function qaWorld(h: Harness): Promise<QaWorld> {
  const w = await srcWorld(h);
  const qcm = await h.user([{ role: 'QC_MANAGER' }]);
  const qcm2 = await h.user([{ role: 'QC_MANAGER' }]);
  const insp = await h.user([{ role: 'QC_INSPECTOR' }]);
  return { w, qcm, qcm2, insp };
}

/** Tech-pack measurements for the S/M/L scale of srcWorld (values in cm). */
export const MEASUREMENTS = {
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

export interface QaPo {
  id: string;
  poNo: string;
  styleId: string;
  /** PO line id by size code. */
  line: Record<'S' | 'M' | 'L', string>;
}

/**
 * An issued finished-goods PO for a style with a released tech pack carrying MEASUREMENTS (DEV), bulk approved,
 * approved by the Founder and issued. `qty` is per size S / M / L.
 */
export async function issuedPo(h: Harness, q: QaWorld, qty: [string, string, string]): Promise<QaPo> {
  const { w } = q;
  const sc = await styleColour(h, w, false);
  const tp = await h
    .http()
    .post('/api/v1/admin/dev/tech-packs')
    .set(w.designer.auth)
    .send({ styleId: sc.styleId, notes: 'v1' })
    .expect(201);
  await h
    .http()
    .put(`/api/v1/admin/dev/tech-packs/${tp.body.id}/measurements`)
    .set(w.designer.auth)
    .send(MEASUREMENTS)
    .expect(200);
  await h.http().post(`/api/v1/admin/dev/tech-packs/${tp.body.id}/release`).set(w.designer.auth).expect(200);
  await approveBulk(h, sc.styleColourId);
  const res = await h
    .http()
    .post('/api/v1/admin/src/purchase-orders')
    .set(w.sm.auth)
    .send({
      poType: 'finished_goods',
      supplierId: w.supplierId,
      legalEntityId: w.fx.legalEntities.sg,
      shipToLocationId: w.fx.locations.wh,
      exFactoryDate: inDays(90),
      matrix: [
        {
          styleColourId: sc.styleColourId,
          unitPrice: '7.5',
          sizes: w.sizes.map((s, i) => ({ sizeId: s.id, qty: qty[i] })),
        },
      ],
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const po = res.body as { id: string; poNo: string };
  const sub = await h
    .http()
    .post(`/api/v1/admin/src/purchase-orders/${po.id}/submit`)
    .set(w.sm.auth)
    .expect(200);
  await h
    .http()
    .post(`/api/v1/admin/approvals/${sub.body.approvalRequestId}/decision`)
    .set(w.founder.auth)
    .send({ decision: 'approve' })
    .expect(200);
  await h.http().post(`/api/v1/admin/src/purchase-orders/${po.id}/issue`).set(w.sm.auth).expect(200);
  const cur = await h.http().get(`/api/v1/admin/src/purchase-orders/${po.id}`).set(w.sm.auth).expect(200);
  const lines = cur.body.lines as { id: string; sizeCode: string; techPackId: string | null }[];
  expect(lines.every((l) => l.techPackId)).toBe(true);
  const by = (c: string) => lines.find((l) => l.sizeCode === c)!.id;
  return { id: po.id, poNo: po.poNo, styleId: sc.styleId, line: { S: by('S'), M: by('M'), L: by('L') } };
}

/** Upload and confirm a small photo as `user`; returns the file id. */
export async function photo(h: Harness, user: User): Promise<string> {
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

/** Headers for an ENZI Field POST (Idempotency-Key required on /field). */
export const fieldKey = () => ({ 'Idempotency-Key': `qa-${randomUUID()}` });
