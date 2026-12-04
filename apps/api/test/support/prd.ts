import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { type Harness, uniq } from './harness.js';
import { inDays, srcWorld, styleColour, type SrcWorld } from './src.js';

type User = Awaited<ReturnType<Harness['user']>>;

export interface PrdWorld extends SrcWorld {
  coord: User;
  lead: User;
}

const SRC = '/api/v1/admin/src';

/** SRC world plus a Production Coordinator, a Sourcing Lead and a material-issue number series. */
export async function prdWorld(h: Harness): Promise<PrdWorld> {
  const w = await srcWorld(h);
  const coord = await h.user([{ role: 'PRODUCTION_COORDINATOR' }]);
  const lead = await h.user([{ role: 'SOURCING_LEAD' }]);
  await h.series('MATERIAL_ISSUE', w.fx.legalEntities.sg, `MI${uniq().slice(-3)}`);
  return { ...w, coord, lead };
}

/** An active contract for the world's supplier with the given penalty clause. */
export async function contract(
  h: Harness,
  w: PrdWorld,
  c: { basis: 'per_day' | 'per_week' | 'none'; ratePct?: string; capPct?: string; graceDays: number },
) {
  const res = await h
    .http()
    .post(`${SRC}/contracts`)
    .set(w.sm.auth)
    .send({
      supplierId: w.supplierId,
      contractNo: `C-${randomUUID().slice(0, 8).toUpperCase()}`,
      startDate: inDays(-200),
      endDate: inDays(400),
      ownerUserId: w.lead.id,
      penaltyBasis: c.basis,
      penaltyRatePct: c.ratePct,
      penaltyCapPct: c.capPct,
      graceDays: c.graceDays,
    })
    .expect(201);
  await h.http().post(`${SRC}/contracts/${res.body.id}/activate`).set(w.sm.auth).expect(200);
  return res.body.id as string;
}

export function decide(h: Harness, w: PrdWorld, requestId: string) {
  return h
    .http()
    .post(`/api/v1/admin/approvals/${requestId}/decision`)
    .set(w.founder.auth)
    .send({ decision: 'approve' })
    .expect(200);
}

/**
 * An approved (and by default issued) finished-goods PO: S/M/L 100/200/100 at 7.50 = 3,000.00 in the supplier
 * currency. Events are drained, so PRD has planned the milestones.
 */
export async function approvedPo(
  h: Harness,
  w: PrdWorld,
  o: { exFactoryDate: string; contractId?: string; graceDays?: number; issue?: boolean },
) {
  const sc = await styleColour(h, w, true);
  const res = await h
    .http()
    .post(`${SRC}/purchase-orders`)
    .set(w.sm.auth)
    .send({
      poType: 'finished_goods',
      supplierId: w.supplierId,
      legalEntityId: w.fx.legalEntities.sg,
      shipToLocationId: w.fx.locations.wh,
      exFactoryDate: o.exFactoryDate,
      contractId: o.contractId,
      graceDays: o.graceDays,
      matrix: [
        {
          styleColourId: sc.styleColourId,
          unitPrice: '7.5',
          sizes: w.sizes.map((s, i) => ({ sizeId: s.id, qty: ['100', '200', '100'][i] })),
        },
      ],
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const sub = await h.http().post(`${SRC}/purchase-orders/${res.body.id}/submit`).set(w.sm.auth).expect(200);
  await decide(h, w, sub.body.approvalRequestId);
  if (o.issue ?? true)
    await h.http().post(`${SRC}/purchase-orders/${res.body.id}/issue`).set(w.sm.auth).expect(200);
  await h.drainEvents();
  return { id: res.body.id as string, poNo: res.body.poNo as string, styleColourId: sc.styleColourId };
}
