import { uuidv7 } from '@enzi/domain-kernel';
import { type Harness, uniq } from './harness.js';

type User = Awaited<ReturnType<Harness['user']>>;

export interface DevRef {
  seasonId: string;
  categoryId: string;
  scaleId: string;
  colourIds: string[];
  materialId: string;
}

/** PIM masters for DEV tests: season, leaf category, S/M/L scale, two colours and a fabric. */
export async function devMasters(h: Harness, merch: User): Promise<DevRef> {
  const s = uniq().slice(-5);
  await h.db.query(
    `INSERT INTO src.supplier (id, supplier_code, legal_name, supplier_type, country_code, currency, status)
     VALUES ($1, $2, 'Dev test factory', 'factory', 'CN', 'USD', 'approved') ON CONFLICT (id) DO NOTHING`,
    [SUPPLIER_ID, `DEVSUP-${s}`],
  );
  const season = await h
    .http()
    .post('/api/v1/admin/pim/seasons')
    .set(merch.auth)
    .send({ code: `DV${s}`.slice(0, 10), name: 'Dev season', startDate: '2027-02-01', endDate: '2027-07-31' })
    .expect(201);
  const root = await h.db.one<{ id: string }>(`SELECT id FROM pim.category WHERE code = 'WOMEN'`);
  const cat = await h
    .http()
    .post('/api/v1/admin/pim/categories')
    .set(merch.auth)
    .send({ parentId: root!.id, code: `LEG_${s}`, name: 'Leggings' })
    .expect(201);
  const scale = await h
    .http()
    .post('/api/v1/admin/pim/size-scales')
    .set(merch.auth)
    .send({
      code: `DSML${s}`,
      name: 'S-L',
      sizes: [
        { code: 'S', label: 'S' },
        { code: 'M', label: 'M' },
        { code: 'L', label: 'L' },
      ],
    })
    .expect(201);
  const colourIds: string[] = [];
  for (const c of ['NV', 'GR']) {
    const res = await h
      .http()
      .post('/api/v1/admin/pim/colours')
      .set(merch.auth)
      .send({ code: `${c}${s}`.slice(0, 10), name: c })
      .expect(201);
    colourIds.push(res.body.id);
  }
  const mat = await h
    .http()
    .post('/api/v1/admin/pim/materials')
    .set(merch.auth)
    .send({ materialCode: `FAB-${s}`, name: 'Nylon spandex', materialType: 'fabric', baseUom: 'M' })
    .expect(201);
  return {
    seasonId: season.body.id,
    categoryId: cat.body.id,
    scaleId: scale.body.id,
    colourIds,
    materialId: mat.body.id,
  };
}

/** A style in development with one colourway. */
export async function devStyle(h: Harness, merch: User, ref: DevRef) {
  const st = await h
    .http()
    .post('/api/v1/admin/pim/styles')
    .set(merch.auth)
    .send({
      styleCode: `DV${uniq().slice(-6)}`,
      name: 'Flow Legging',
      categoryId: ref.categoryId,
      gender: 'women',
      seasonId: ref.seasonId,
      sizeScaleId: ref.scaleId,
    })
    .expect(201);
  const col = await h
    .http()
    .post(`/api/v1/admin/pim/styles/${st.body.id}/colours`)
    .set(merch.auth)
    .send({ colourId: ref.colourIds[0] })
    .expect(201);
  await h
    .http()
    .post(`/api/v1/admin/pim/styles/${st.body.id}/actions/start_development`)
    .set(merch.auth)
    .expect(200);
  return { styleId: st.body.id as string, styleColourId: col.body.id as string };
}

/** A real supplier row (dev.sample.supplier_id references src.supplier). Created once per test file by devMasters. */
const SUPPLIER_ID = uuidv7();
export const supplierId = () => SUPPLIER_ID;
