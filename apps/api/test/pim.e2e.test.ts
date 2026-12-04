import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RequestContext } from '../src/platform/context/request-context.js';
import { PriceService } from '../src/modules/pim/index.js';
import { StyleService } from '../src/modules/pim/index.js';
import { Harness, uniq } from './support/harness.js';

const h = new Harness();
let merch: Awaited<ReturnType<Harness['user']>>;
let founder: Awaited<ReturnType<Harness['user']>>;
let fc: Awaited<ReturnType<Harness['user']>>;
let reviewer: Awaited<ReturnType<Harness['user']>>;
let ref: { seasonId: string; categoryId: string; scaleId: string; colours: string[]; hsnId: string };

beforeAll(async () => {
  await h.start();
  merch = await h.user([{ role: 'MERCHANDISER' }]);
  founder = await h.user([{ role: 'FOUNDER' }]);
  fc = await h.user([{ role: 'FINANCE_CONTROLLER' }]);
  reviewer = await h.user([{ role: 'EXTERNAL_REVIEWER' }]);
  const s = uniq().slice(-5);
  const season = await h
    .http()
    .post('/api/v1/admin/pim/seasons')
    .set(merch.auth)
    .send({ code: `SS${s}`.slice(0, 10), name: 'SS27', startDate: '2027-02-01', endDate: '2027-07-31' })
    .expect(201);
  const root = await h.db.one<{ id: string }>(`SELECT id FROM pim.category WHERE code = 'MEN'`);
  const cat = await h
    .http()
    .post('/api/v1/admin/pim/categories')
    .set(merch.auth)
    .send({ parentId: root!.id, code: `TEES_${s}`, name: 'Tees' })
    .expect(201);
  expect(cat.body.level).toBe(2);
  const scale = await h
    .http()
    .post('/api/v1/admin/pim/size-scales')
    .set(merch.auth)
    .send({
      code: `SML${s}`,
      name: 'S-L',
      sizes: [
        { code: 'S', label: 'S' },
        { code: 'M', label: 'M' },
        { code: 'L', label: 'L' },
      ],
    })
    .expect(201);
  const colours = [];
  for (const c of ['BK', 'OL']) {
    colours.push(
      (
        await h
          .http()
          .post('/api/v1/admin/pim/colours')
          .set(merch.auth)
          .send({ code: `${c}${s}`.slice(0, 10), name: c })
          .expect(201)
      ).body.id,
    );
  }
  const hsn = await h
    .http()
    .post('/api/v1/admin/tax/hsn-codes')
    .set(fc.auth)
    .send({
      code: `61${String(Math.floor(Math.random() * 999999)).padStart(6, '0')}`,
      description: 'Knitted T-shirts',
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
  expect(rule.body.status).toBe('pending_approval');
  await h
    .http()
    .post(`/api/v1/admin/approvals/${rule.body.approvalRequestId}/decision`)
    .set(reviewer.auth)
    .send({ decision: 'approve' })
    .expect(200);
  ref = {
    seasonId: season.body.id,
    categoryId: cat.body.id,
    scaleId: scale.body.id,
    colours,
    hsnId: hsn.body.id,
  };
});
afterAll(() => h.stop());

async function newStyle(extra: Record<string, unknown> = {}) {
  const res = await h
    .http()
    .post('/api/v1/admin/pim/styles')
    .set(merch.auth)
    .send({
      styleCode: `ST${uniq().slice(-6)}`,
      name: 'Pace Tee',
      categoryId: ref.categoryId,
      gender: 'men',
      seasonId: ref.seasonId,
      sizeScaleId: ref.scaleId,
      ...extra,
    })
    .expect(201);
  return res.body as { id: string; styleCode: string };
}

describe('AC-04 styles and SKUs', () => {
  it('generates one SKU per colour × size with unique codes and barcodes', async () => {
    const st = await newStyle();
    for (const c of ref.colours)
      await h
        .http()
        .post(`/api/v1/admin/pim/styles/${st.id}/colours`)
        .set(merch.auth)
        .send({ colourId: c, unitWeightKg: '0.180' })
        .expect(201);
    const full = await h.http().get(`/api/v1/admin/pim/styles/${st.id}`).set(merch.auth).expect(200);
    expect(full.body.skus).toHaveLength(6);
    const codes = full.body.skus.map((k: { skuCode: string }) => k.skuCode);
    expect(new Set(codes).size).toBe(6);
    expect(codes[0]).toMatch(new RegExp(`^${st.styleCode}-[A-Z0-9]+-S$`));
    expect(full.body.skus.every((k: { primaryBarcode: string }) => /^20\d{11}$/.test(k.primaryBarcode))).toBe(
      true,
    );
    const dup = await h
      .http()
      .post(`/api/v1/admin/pim/styles/${st.id}/colours`)
      .set(merch.auth)
      .send({ colourId: ref.colours[0] });
    expect(dup.status).toBe(409);
  });

  it('refuses to change the size scale once a PO references the style', async () => {
    const st = await newStyle();
    await h
      .http()
      .post(`/api/v1/admin/pim/styles/${st.id}/colours`)
      .set(merch.auth)
      .send({ colourId: ref.colours[0] })
      .expect(201);
    const other = await h.db.one<{ id: string }>(`SELECT id FROM pim.size_scale WHERE code = 'ALPHA_XS_XXL'`);
    // Before any PO: allowed, SKUs regenerated for the new scale.
    const ok = await h
      .http()
      .patch(`/api/v1/admin/pim/styles/${st.id}`)
      .set(merch.auth)
      .send({ sizeScaleId: other!.id })
      .expect(200);
    expect(ok.body.sizeScaleId).toBe(other!.id);
    const after = await h.http().get(`/api/v1/admin/pim/styles/${st.id}`).set(merch.auth);
    expect(after.body.skus).toHaveLength(6);
    await h.app.get(StyleService).markStyleReferenced(st.id);
    const refused = await h
      .http()
      .patch(`/api/v1/admin/pim/styles/${st.id}`)
      .set(merch.auth)
      .send({ sizeScaleId: ref.scaleId });
    expect(refused.body.code).toBe('PIM_SCALE_LOCKED');
    const code = await h
      .http()
      .patch(`/api/v1/admin/pim/styles/${st.id}`)
      .set(merch.auth)
      .send({ styleCode: 'NEWCODE1' });
    expect(code.body.code).toBe('PIM_STYLE_CODE_LOCKED');
  });

  it('only designers and merchandisers maintain styles', async () => {
    const store = await h.user([{ role: 'STORE_STAFF' }]);
    const r = await h.http().post('/api/v1/admin/pim/styles').set(store.auth).send({});
    expect(r.status).toBe(403);
    await h.http().get('/api/v1/admin/pim/styles').set(store.auth).expect(200);
  });
});

describe('AC-05 prices take effect only after approval and from valid_from', () => {
  it('applies an approved price and serves it identically to every channel', async () => {
    const st = await newStyle({ hsnCodeId: ref.hsnId });
    const col = await h
      .http()
      .post(`/api/v1/admin/pim/styles/${st.id}/colours`)
      .set(merch.auth)
      .send({ colourId: ref.colours[0] })
      .expect(201);
    const skuId = col.body.skus[0].id;
    const pc = await h
      .http()
      .post('/api/v1/admin/pim/price-changes')
      .set(merch.auth)
      .send({
        priceList: 'RETAIL_INR',
        validFrom: '2026-01-01',
        lines: [{ styleColourId: col.body.id, price: '2499', mrp: '2499' }],
      })
      .expect(201);
    expect(pc.body.status).toBe('pending_approval');
    const before = await h.http().get(`/api/v1/admin/pim/prices/${skuId}`).set(merch.auth).expect(200);
    expect(before.body).toEqual({}); // null: no price until approved
    const self = await h
      .http()
      .post(`/api/v1/admin/approvals/${pc.body.approvalRequestId}/decision`)
      .set(merch.auth)
      .send({ decision: 'approve' });
    expect(self.status).toBe(403);
    await h
      .http()
      .post(`/api/v1/admin/approvals/${pc.body.approvalRequestId}/decision`)
      .set(founder.auth)
      .send({ decision: 'approve' })
      .expect(200);
    const now = await h.http().get(`/api/v1/admin/pim/prices/${skuId}`).set(merch.auth).expect(200);
    expect(now.body.price).toBe('2499.00');
    const member = await h
      .http()
      .get(`/api/v1/admin/pim/prices/${skuId}?member=true`)
      .set(merch.auth)
      .expect(200);
    expect(member.body.price).toBe('2499.00'); // no member list price: falls back to retail

    // A future-dated change does not affect today's price, and applies from its date.
    const fut = await h
      .http()
      .post('/api/v1/admin/pim/price-changes')
      .set(merch.auth)
      .send({ priceList: 'RETAIL_INR', validFrom: '2099-01-01', lines: [{ skuId, price: '1999' }] })
      .expect(201);
    await h
      .http()
      .post(`/api/v1/admin/approvals/${fut.body.approvalRequestId}/decision`)
      .set(founder.auth)
      .send({ decision: 'approve' })
      .expect(200);
    const prices = h.app.get(PriceService);
    expect((await prices.priceFor(skuId))?.price).toBe('2499.00');
    expect((await prices.priceFor(skuId, new Date('2099-01-01T00:00:00+05:30')))?.price).toBe('1999.00');
    expect((await prices.priceFor(skuId, new Date('2098-12-31T23:59:00+05:30')))?.price).toBe('2499.00');
  });

  it('a rejected change never takes effect', async () => {
    const st = await newStyle();
    const col = await h
      .http()
      .post(`/api/v1/admin/pim/styles/${st.id}/colours`)
      .set(merch.auth)
      .send({ colourId: ref.colours[1] })
      .expect(201);
    const pc = await h
      .http()
      .post('/api/v1/admin/pim/price-changes')
      .set(merch.auth)
      .send({
        priceList: 'RETAIL_INR',
        validFrom: '2026-01-01',
        lines: [{ styleColourId: col.body.id, price: '999' }],
      })
      .expect(201);
    await h
      .http()
      .post(`/api/v1/admin/approvals/${pc.body.approvalRequestId}/decision`)
      .set(founder.auth)
      .send({ decision: 'reject', comment: 'no' })
      .expect(200);
    expect(await h.app.get(PriceService).priceFor(col.body.skus[0].id)).toBeNull();
    const doc = await h.http().get(`/api/v1/admin/pim/price-changes/${pc.body.id}`).set(merch.auth);
    expect(doc.body.status).toBe('rejected');
  });
});

describe('style lifecycle and sellability', () => {
  it('activates only when HSN, price, barcodes and images are complete, then sells with the slab tax rate', async () => {
    const st = await newStyle({ hsnCodeId: ref.hsnId });
    const col = await h
      .http()
      .post(`/api/v1/admin/pim/styles/${st.id}/colours`)
      .set(merch.auth)
      .send({ colourId: ref.colours[0] })
      .expect(201);
    await h
      .http()
      .post(`/api/v1/admin/pim/styles/${st.id}/actions/start_development`)
      .set(merch.auth)
      .expect(200);
    const noBulk = await h.http().post(`/api/v1/admin/pim/styles/${st.id}/actions/activate`).set(merch.auth);
    expect(noBulk.body.code).toBe('INVALID_STATE_TRANSITION');
    await RequestContext.asSystem(() => h.app.get(StyleService).setBulkApproved(col.body.id, true, null));
    const approved = await h.http().get(`/api/v1/admin/pim/styles/${st.id}`).set(merch.auth);
    expect(approved.body.status).toBe('approved');
    const incomplete = await h
      .http()
      .post(`/api/v1/admin/pim/styles/${st.id}/actions/activate`)
      .set(merch.auth);
    expect(incomplete.body.code).toBe('PIM_STYLE_INCOMPLETE');
    expect(JSON.parse(incomplete.body.detail).missing).toEqual(
      expect.arrayContaining([expect.stringMatching(/^retail_price:/), expect.stringMatching(/^images:/)]),
    );
    const pc = await h
      .http()
      .post('/api/v1/admin/pim/price-changes')
      .set(merch.auth)
      .send({
        priceList: 'RETAIL_INR',
        validFrom: '2026-01-01',
        lines: [{ styleColourId: col.body.id, price: '2899' }],
      })
      .expect(201);
    await h
      .http()
      .post(`/api/v1/admin/approvals/${pc.body.approvalRequestId}/decision`)
      .set(founder.auth)
      .send({ decision: 'approve' })
      .expect(200);
    const f = await h
      .http()
      .post('/api/v1/admin/files')
      .set(merch.auth)
      .send({ originalName: 'front.jpg', mimeType: 'image/jpeg', sizeBytes: 3 })
      .expect(201);
    const u = new URL(f.body.uploadUrl);
    await h
      .http()
      .put(u.pathname + u.search)
      .set('content-type', 'application/octet-stream')
      .send(Buffer.from([0xff, 0xd8, 0xff]))
      .expect(204);
    await h.http().post(`/api/v1/admin/files/${f.body.file.id}/confirm`).set(merch.auth).expect(200);
    await h
      .http()
      .post('/api/v1/admin/attachments')
      .set(merch.auth)
      .send({
        fileId: f.body.file.id,
        subjectType: 'pim.style_colour',
        subjectId: col.body.id,
        purpose: 'product_image',
      })
      .expect(201);
    const active = await h
      .http()
      .post(`/api/v1/admin/pim/styles/${st.id}/actions/activate`)
      .set(merch.auth)
      .expect(200);
    expect(active.body.status).toBe('active');
    const sell = await h
      .http()
      .get(`/api/v1/admin/pim/sellable/${col.body.skus[0].id}`)
      .set(merch.auth)
      .expect(200);
    expect(sell.body.price).toBe('2899.00');
    expect(sell.body.taxRatePct).toBe('18.0000'); // 2899/1.05 = 2760.95 >= 2500 threshold
  });

  it('refuses to sell an inactive style', async () => {
    const st = await newStyle({ hsnCodeId: ref.hsnId });
    const col = await h
      .http()
      .post(`/api/v1/admin/pim/styles/${st.id}/colours`)
      .set(merch.auth)
      .send({ colourId: ref.colours[0] })
      .expect(201);
    const r = await h.http().get(`/api/v1/admin/pim/sellable/${col.body.skus[0].id}`).set(merch.auth);
    expect(r.body.code).toBe('PIM_STYLE_NOT_ACTIVE');
  });
});

describe('materials (AC-10 conversions)', () => {
  it('converts metres to kilograms and rolls with material-specific factors', async () => {
    const designer = await h.user([{ role: 'DESIGNER' }]);
    const m = await h
      .http()
      .post('/api/v1/admin/pim/materials')
      .set(designer.auth)
      .send({
        materialCode: `FAB-${uniq().slice(-6)}`,
        name: 'Interlock 88/12',
        materialType: 'fabric',
        composition: '88% polyester 12% elastane',
        gsm: 220,
        widthCm: 150,
        baseUom: 'M',
        conversions: [
          { fromUom: 'M', toUom: 'KG', factor: '0.33' },
          { fromUom: 'ROLL', toUom: 'M', factor: '50' },
        ],
        technologyIds: [
          (await h.db.one<{ id: string }>(`SELECT id FROM pim.technology WHERE code = 'QUICK_DRY'`))!.id,
        ],
      })
      .expect(201);
    const org = (await import('../src/platform/org/org.service.js')).OrgService;
    const svc = h.app.get(org);
    expect((await svc.convertQty('1000', 'M', 'KG', m.body.id)).toFixed(3)).toBe('330.000');
    expect((await svc.convertQty('1000', 'M', 'ROLL', m.body.id)).toFixed(3)).toBe('20.000');
    const full = await h
      .http()
      .get(`/api/v1/admin/pim/materials/${m.body.id}`)
      .set(designer.auth)
      .expect(200);
    expect(full.body.technologies[0].code).toBe('QUICK_DRY');
  });
});

describe('tax configuration approval', () => {
  it('rules are unused until the external reviewer approves them', async () => {
    const hsn = await h
      .http()
      .post('/api/v1/admin/tax/hsn-codes')
      .set(fc.auth)
      .send({
        code: `62${String(Math.floor(Math.random() * 999999)).padStart(6, '0')}`,
        description: 'Woven',
      })
      .expect(201);
    const r = await h
      .http()
      .post('/api/v1/admin/tax/rate-rules')
      .set(fc.auth)
      .send({ hsnCodeId: hsn.body.id, effectiveFrom: '2025-01-01', rateBelowPct: '12' })
      .expect(201);
    const { TaxConfigService } = await import('../src/modules/fin/index.js');
    const tax = h.app.get(TaxConfigService);
    await expect(tax.rateFor(hsn.body.id, '100', '2026-01-01')).rejects.toMatchObject({
      code: 'TAX_RULE_MISSING',
    });
    const fcSelf = await h
      .http()
      .post(`/api/v1/admin/approvals/${r.body.approvalRequestId}/decision`)
      .set(founder.auth)
      .send({ decision: 'approve' });
    expect(fcSelf.body.code).toBe('WF_NOT_APPROVER');
    await h
      .http()
      .post(`/api/v1/admin/approvals/${r.body.approvalRequestId}/decision`)
      .set(reviewer.auth)
      .send({ decision: 'approve' })
      .expect(200);
    expect((await tax.rateFor(hsn.body.id, '100', '2026-01-01')).ratePct.toFixed(0)).toBe('12');
  });
});
