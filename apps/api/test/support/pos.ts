import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { devMasters } from './dev.js';
import { type Fixture, type Harness, uniq } from './harness.js';
import { seedStock } from './inv.js';

type User = Awaited<ReturnType<Harness['user']>>;

export const idem = () => ({ 'Idempotency-Key': randomUUID() });
export const now = () => new Date().toISOString();

export interface PosWorld {
  org: Fixture;
  taxRegistrationId: string;
  staff: User;
  manager: User;
  fc: User;
  it: User;
  merch: User;
  founder: User;
  /** Register at the Mumbai store and its till device token. */
  registerId: string;
  deviceToken: string;
  device: Record<string, string>;
  hsnId: string;
}

/** Enrol a till PC at a store (platform devices endpoint) and bind a register to it. */
export async function register(h: Harness, w: Pick<PosWorld, 'it'>, locationId: string) {
  const dev = await h
    .http()
    .post('/api/v1/admin/devices')
    .set(w.it.auth)
    .send({ locationId, deviceType: 'till_pc', label: 'Till 1' })
    .expect(201);
  const reg = await h
    .http()
    .post('/api/v1/admin/pos/registers')
    .set(w.it.auth)
    .send({ locationId, code: `T${uniq().slice(-6)}`, deviceId: dev.body.id, cardTerminalRef: 'TERM-1' });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return {
    registerId: reg.body.id as string,
    deviceToken: dev.body.deviceToken as string,
    deviceId: dev.body.id,
  };
}

/** Organisation, store users, a register with its device, GST series and an approved value-slab tax rule. */
export async function posWorld(h: Harness): Promise<PosWorld> {
  const org = await h.org();
  const mum = org.locations.mum;
  const loc = await h.db.one<{ tax_registration_id: string }>(
    `SELECT tax_registration_id FROM org.location WHERE id = $1`,
    [mum],
  );
  const taxRegistrationId = loc!.tax_registration_id;
  for (const l of [org.locations.mum, org.locations.del]) {
    await h.series('POS_INVOICE', org.legalEntities.in, `I${uniq().slice(-3)}`, {
      gapFree: true,
      taxRegistrationId,
      locationId: l,
    });
    await h.series('POS_CREDIT_NOTE', org.legalEntities.in, `C${uniq().slice(-3)}`, {
      gapFree: true,
      taxRegistrationId,
      locationId: l,
    });
  }
  const staff = await h.user([{ role: 'STORE_STAFF', scopeType: 'location', scopeId: mum }]);
  const manager = await h.user([{ role: 'STORE_MANAGER', scopeType: 'location', scopeId: mum }]);
  const fc = await h.user([{ role: 'FINANCE_CONTROLLER' }]);
  const it = await h.user([{ role: 'IT_ADMIN' }]);
  const merch = await h.user([{ role: 'MERCHANDISER' }]);
  const founder = await h.user([{ role: 'FOUNDER' }]);
  const reviewer = await h.user([{ role: 'EXTERNAL_REVIEWER' }]);
  const r = await register(h, { it }, mum);
  const hsn = await h
    .http()
    .post('/api/v1/admin/tax/hsn-codes')
    .set(fc.auth)
    .send({
      code: `61${String(Math.floor(Math.random() * 999999)).padStart(6, '0')}`,
      description: 'Leggings',
    })
    .expect(201);
  const rule = await h
    .http()
    .post('/api/v1/admin/tax/rate-rules')
    .set(fc.auth)
    .send({
      hsnCodeId: hsn.body.id,
      effectiveFrom: '2025-01-01',
      unitValueThreshold: '2500',
      rateBelowPct: '5',
      rateAtOrAbovePct: '18',
    })
    .expect(201);
  await h
    .http()
    .post(`/api/v1/admin/approvals/${rule.body.approvalRequestId}/decision`)
    .set(reviewer.auth)
    .send({ decision: 'approve' })
    .expect(200);
  return {
    org,
    taxRegistrationId,
    staff,
    manager,
    fc,
    it,
    merch,
    founder,
    registerId: r.registerId,
    deviceToken: r.deviceToken,
    device: { 'X-Device-Token': r.deviceToken },
    hsnId: hsn.body.id,
  };
}

/**
 * An active, priced style with S/M/L SKUs: retail ₹1050 and member ₹945 (tax-inclusive, 5% slab), stocked at the
 * Mumbai store. Activation is set directly (the PIM activation path is tested in PIM).
 */
export async function sellableStyle(
  h: Harness,
  w: PosWorld,
  opts: { retail?: string; member?: string; stock?: number } = {},
) {
  const ref = await devMasters(h, w.merch);
  const st = await h
    .http()
    .post('/api/v1/admin/pim/styles')
    .set(w.merch.auth)
    .send({
      styleCode: `PS${uniq().slice(-6)}`,
      name: 'Studio Legging',
      categoryId: ref.categoryId,
      gender: 'women',
      seasonId: ref.seasonId,
      sizeScaleId: ref.scaleId,
      hsnCodeId: w.hsnId,
    })
    .expect(201);
  const col = await h
    .http()
    .post(`/api/v1/admin/pim/styles/${st.body.id}/colours`)
    .set(w.merch.auth)
    .send({ colourId: ref.colourIds[0] })
    .expect(201);
  await h.db.query(`UPDATE pim.style SET status = 'active' WHERE id = $1`, [st.body.id]);
  await h.db.query(`UPDATE pim.sku SET status = 'active' WHERE style_colour_id = $1`, [col.body.id]);
  for (const [list, price] of [
    ['RETAIL_INR', opts.retail ?? '1050'],
    ['MEMBER_INR', opts.member ?? '945'],
  ] as const) {
    const pc = await h
      .http()
      .post('/api/v1/admin/pim/price-changes')
      .set(w.merch.auth)
      .send({ priceList: list, validFrom: '2026-01-01', lines: [{ styleColourId: col.body.id, price }] })
      .expect(201);
    await h
      .http()
      .post(`/api/v1/admin/approvals/${pc.body.approvalRequestId}/decision`)
      .set(w.founder.auth)
      .send({ decision: 'approve' })
      .expect(200);
  }
  const skus = col.body.skus as { id: string; skuCode: string; barcode: string }[];
  if ((opts.stock ?? 10) > 0)
    for (const s of skus) await seedStock(h, s.id, w.org.locations.mum, opts.stock ?? 10);
  return { styleId: st.body.id as string, skus };
}

/** Open a session on the world's register (float ₹2000 by default). */
export async function openSession(h: Harness, w: PosWorld, float = '2000') {
  const r = await h
    .http()
    .post(`/api/v1/store/pos/registers/${w.registerId}/sessions/open`)
    .set(w.staff.auth)
    .set(w.device)
    .set(idem())
    .send({ openingFloat: float });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}

export async function cart(h: Harness, w: PosWorld, sessionId: string) {
  const r = await h.http().post('/api/v1/store/pos/sales').set(w.staff.auth).set(idem()).send({ sessionId });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}

export function post(h: Harness, u: User, path: string, body: unknown, extra: Record<string, string> = {}) {
  return h
    .http()
    .post(`/api/v1/store/pos${path}`)
    .set(u.auth)
    .set(idem())
    .set(extra)
    .send(body as object);
}
