import { uuidv7 } from '@enzi/domain-kernel';
import { expect } from 'vitest';
import { RequestContext } from '../../src/platform/context/request-context.js';
import { StyleService } from '../../src/modules/pim/index.js';
import { uniq, type Fixture, type Harness } from './harness.js';

type User = Awaited<ReturnType<Harness['user']>>;

export interface SrcWorld {
  fx: Fixture;
  sm: User;
  founder: User;
  fc: User;
  merch: User;
  designer: User;
  termId: string;
  supplierId: string;
  siteLocationId: string;
  sizes: { id: string; code: string }[];
  materialId: string;
}

/** Org, users, an approved factory with a payment term and a material-holding site, a size scale and a fabric. */
export async function srcWorld(h: Harness): Promise<SrcWorld> {
  const fx = await h.org();
  await h.series('PO', fx.legalEntities.sg, `PO${uniq().slice(-3)}`);
  const sm = await h.user([
    { role: 'SOURCING_MANAGER', scopeType: 'legal_entity', scopeId: fx.legalEntities.sg },
  ]);
  const founder = await h.user([{ role: 'FOUNDER' }]);
  const fc = await h.user([{ role: 'FINANCE_CONTROLLER' }]);
  const merch = await h.user([{ role: 'MERCHANDISER' }]);
  const designer = await h.user([{ role: 'DESIGNER' }]);
  const s = uniq().slice(-6);

  const term = await h
    .http()
    .post('/api/v1/admin/src/payment-terms')
    .set(sm.auth)
    .send({
      code: `T${s}`,
      description: '30% on PO, 70% 60 days after B/L',
      lines: [
        { percent: '30', trigger: 'po_date' },
        { percent: '70', trigger: 'bl_date', daysAfter: 60 },
      ],
    })
    .expect(201);
  const sup = await h
    .http()
    .post('/api/v1/admin/src/suppliers')
    .set(sm.auth)
    .send({
      supplierCode: `F${s}`,
      legalName: `Factory ${s}`,
      supplierType: 'factory',
      countryCode: 'VN',
      currency: 'USD',
      paymentTermId: term.body.id,
      defaultIncoterm: 'FOB',
      sourcingModelDefault: 'factory_sources_fabric',
    })
    .expect(201);
  await h
    .http()
    .patch(`/api/v1/admin/src/suppliers/${sup.body.id}`)
    .set(sm.auth)
    .send({ status: 'approved' })
    .expect(200);
  await h
    .http()
    .post(`/api/v1/admin/src/suppliers/${sup.body.id}/contacts`)
    .set(sm.auth)
    .send({ name: 'Ms Lan', email: `lan.${s.toLowerCase()}@factory.test`, isPrimary: true })
    .expect(201);
  const site = await h
    .http()
    .post(`/api/v1/admin/src/suppliers/${sup.body.id}/sites`)
    .set(sm.auth)
    .send({
      name: 'Main plant',
      city: 'Ho Chi Minh City',
      countryCode: 'VN',
      holdsMaterials: { legalEntityId: fx.legalEntities.sg, locationCode: `SS-${s}` },
    })
    .expect(201);
  expect(site.body.locationId).toBeTruthy();

  const scale = await h
    .http()
    .post('/api/v1/admin/pim/size-scales')
    .set(merch.auth)
    .send({
      code: `SC${s}`,
      name: 'S-L',
      sizes: [
        { code: 'S', label: 'S' },
        { code: 'M', label: 'M' },
        { code: 'L', label: 'L' },
      ],
    })
    .expect(201);
  const sizes = await h.db.query<{ id: string; code: string }>(
    `SELECT id, code FROM pim.size WHERE size_scale_id = $1 ORDER BY sort_order`,
    [scale.body.id],
  );
  const mat = await h
    .http()
    .post('/api/v1/admin/pim/materials')
    .set(designer.auth)
    .send({
      materialCode: `FAB-${s}`,
      name: 'Interlock 88/12',
      materialType: 'fabric',
      gsm: 220,
      widthCm: 150,
      baseUom: 'M',
      conversions: [
        { fromUom: 'M', toUom: 'KG', factor: '0.33' },
        { fromUom: 'ROLL', toUom: 'M', factor: '50' },
      ],
    })
    .expect(201);
  return {
    fx,
    sm,
    founder,
    fc,
    merch,
    designer,
    termId: term.body.id,
    supplierId: sup.body.id,
    siteLocationId: site.body.locationId,
    sizes,
    materialId: mat.body.id,
  };
}

/** A style with one colourway in the world's size scale; `bulkApproved` sets the DEV gate in PIM. */
export async function styleColour(h: Harness, w: SrcWorld, bulkApproved: boolean) {
  const s = uniq().slice(-6);
  const season = await h
    .http()
    .post('/api/v1/admin/pim/seasons')
    .set(w.merch.auth)
    .send({ code: `SS${s}`.slice(0, 10), name: 'SS27', startDate: '2027-02-01', endDate: '2027-07-31' })
    .expect(201);
  const root = await h.db.one<{ id: string }>(`SELECT id FROM pim.category WHERE code = 'MEN'`);
  const cat = await h
    .http()
    .post('/api/v1/admin/pim/categories')
    .set(w.merch.auth)
    .send({ parentId: root!.id, code: `TEES_${s}`, name: 'Tees' })
    .expect(201);
  const scaleId = (await h.db.one<{ size_scale_id: string }>(
    `SELECT size_scale_id FROM pim.size WHERE id = $1`,
    [w.sizes[0]!.id],
  ))!.size_scale_id;
  const colour = await h
    .http()
    .post('/api/v1/admin/pim/colours')
    .set(w.merch.auth)
    .send({ code: `BK${s}`.slice(0, 10), name: 'Black' })
    .expect(201);
  const st = await h
    .http()
    .post('/api/v1/admin/pim/styles')
    .set(w.merch.auth)
    .send({
      styleCode: `ST${s}`,
      name: 'Pace Tee',
      categoryId: cat.body.id,
      gender: 'men',
      seasonId: season.body.id,
      sizeScaleId: scaleId,
    })
    .expect(201);
  const col = await h
    .http()
    .post(`/api/v1/admin/pim/styles/${st.body.id}/colours`)
    .set(w.merch.auth)
    .send({ colourId: colour.body.id })
    .expect(201);
  if (bulkApproved) await approveBulk(h, col.body.id);
  return { styleId: st.body.id as string, styleColourId: col.body.id as string };
}

export async function approveBulk(h: Harness, styleColourId: string) {
  // In the real flow DEV bulk-approves only against a released tech pack; give the style one for PO lines.
  await h.db.query(
    `INSERT INTO dev.tech_pack (id, style_id, version_no, status, released_at)
     SELECT $2, sc.style_id, 1, 'released', now() FROM pim.style_colour sc
     WHERE sc.id = $1 AND NOT EXISTS (SELECT 1 FROM dev.tech_pack t WHERE t.style_id = sc.style_id AND t.status = 'released')`,
    [styleColourId, uuidv7()],
  );
  await RequestContext.asSystem(() => h.app.get(StyleService).setBulkApproved(styleColourId, true, null));
}

export function inDays(n: number): string {
  const d = new Date(Date.now() + 5.5 * 3600_000);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
