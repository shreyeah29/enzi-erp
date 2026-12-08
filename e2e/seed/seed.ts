/**
 * E2E dataset (spec §15 "End-to-end"). Run by global-setup.ts before the specs, after the API is up.
 *
 * It works through the real HTTP API of the server under test (E2E_API_URL), as the API e2e helpers in
 * apps/api/test/support and perf/seed.ts do. Only what those helpers also do directly is done directly, through an
 * in-process app booted from apps/api/dist (no HTTP listener, no worker): user rows (no user-admin API issues
 * passwords yet), organisation rows (entity, GSTIN, locations, fiscal periods, number series), activation flags,
 * the DEV tech-pack / bulk-approval gate, and stock receipts through StockService.
 *
 * Every run creates a new, separate dataset tagged with a random suffix, so runs never collide and the database is
 * never reset. Output: e2e/.data/fixture.json (git-ignored), read by the specs through fixture.ts.
 *
 * Run (global-setup does this):  node --experimental-strip-types e2e/seed/seed.ts
 * Environment: DATABASE_URL, JWT_SECRET, DATA_ENCRYPTION_KEY (same as the API under test), E2E_API_URL.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, '../../apps/api/dist');

process.env.NODE_ENV ??= 'test';
process.env.PROCESS_ROLE = 'api';
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const API = `${process.env.E2E_API_URL ?? 'http://127.0.0.1:3200'}/api/v1`;
const OUT = process.env.E2E_FIXTURE ?? resolve(here, '../.data/fixture.json');
const PASSWORD = 'Correct-Horse-Battery-9';

const { createApp } = await import(`${dist}/bootstrap.js`);
const { Db } = await import(`${dist}/platform/db/db.js`);
const { AuthService } = await import(`${dist}/platform/iam/auth.service.js`);
const { RequestContext } = await import(`${dist}/platform/context/request-context.js`);
const { StockService } = await import(`${dist}/modules/inv/index.js`);
const { StyleService } = await import(`${dist}/modules/pim/index.js`);
const { uuidv7 } = await import(resolve(here, '../../packages/domain-kernel/dist/index.js'));

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface User {
  id: string;
  email: string;
  token: string;
}

const t0 = Date.now();
const log = (m: string) => console.warn(`[e2e seed +${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
/** Run tag: unique codes per run. Upper-case hex, 6 characters. */
const tag = randomUUID().replace(/-/g, '').slice(-6).toUpperCase();

const app = await createApp({ startWorker: false });
await app.init();
/** The part of the API's Db (apps/api/src/platform/db/db.ts) the seed uses; the dist import is untyped. */
interface SeedDb {
  query<T extends object = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T extends object = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
}
const db: SeedDb = app.get(Db);

async function http(method: string, path: string, body: unknown, token?: string, extra: Json = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'idempotency-key': randomUUID(),
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (res.status >= 300) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 600)}`);
  return (text ? JSON.parse(text) : {}) as Json;
}
const post = (p: string, b: unknown, t?: string, x?: Json) => http('POST', p, b, t, x);
const get = (p: string, t?: string) => http('GET', p, undefined, t);

// ---------------------------------------------------------------------------------------------------------------
// Users (as Harness.user does)
// ---------------------------------------------------------------------------------------------------------------
const hashed: string = await app.get(AuthService).hashPassword(PASSWORD);
let userSeq = 0;
async function user(
  name: string,
  roles: { role: string; scopeType?: 'global' | 'legal_entity' | 'location'; scopeId?: string }[],
): Promise<User> {
  const id = uuidv7();
  const email = `e2e-${tag}-${++userSeq}-${name}@e2e.enzi`.toLowerCase();
  await db.query(
    `INSERT INTO iam."user" (id, email, display_name, password_hash, status, mfa_required) VALUES ($1,$2,$3,$4,'active',false)`,
    [id, email, `E2E ${name} ${tag}`, hashed],
  );
  for (const r of roles)
    await db.query(
      `INSERT INTO iam.role_assignment (id, user_id, role_id, scope_type, scope_id)
       SELECT $1, $2, id, $4, $5 FROM iam.role WHERE code = $3`,
      [uuidv7(), id, r.role, r.scopeType ?? 'global', r.scopeId ?? null],
    );
  const res = await post('/auth/login', { email, password: PASSWORD });
  return { id, email, token: res.accessToken };
}
const approve = (approvalRequestId: string, u: User) =>
  post(`/admin/approvals/${approvalRequestId}/decision`, { decision: 'approve' }, u.token);

/** Fiscal periods (12 months from each start) for an entity. */
async function fiscalYears(legalEntityId: string, years: [string, string][]) {
  for (const [fyStart, fy] of years)
    for (let m = 0; m < 12; m++) {
      const start = new Date(`${fyStart}T00:00:00Z`);
      const a = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + m, 1));
      const b = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + m + 1, 0));
      await db.query(
        `INSERT INTO org.fiscal_period (id, legal_entity_id, fiscal_year, period_no, start_date, end_date)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [uuidv7(), legalEntityId, fy, m + 1, a.toISOString().slice(0, 10), b.toISOString().slice(0, 10)],
      );
    }
}
async function series(
  docType: string,
  legalEntityId: string,
  prefix: string,
  opts: { gapFree?: boolean; taxRegistrationId?: string; locationId?: string } = {},
) {
  const years = await db.query<{ fiscal_year: string }>(
    `SELECT DISTINCT fiscal_year FROM org.fiscal_period WHERE legal_entity_id = $1`,
    [legalEntityId],
  );
  for (const y of years)
    await db.query(
      `INSERT INTO org.number_series (id, doc_type, legal_entity_id, tax_registration_id, location_id, fiscal_year, prefix, gap_free)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [
        uuidv7(),
        docType,
        legalEntityId,
        opts.taxRegistrationId ?? null,
        opts.locationId ?? null,
        y.fiscal_year,
        `${prefix}${y.fiscal_year.slice(2, 4)}-`,
        opts.gapFree ?? false,
      ],
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Organisation: an IN entity (holds stock) with a GSTIN, an online-fulfilment warehouse and one store
// ---------------------------------------------------------------------------------------------------------------
log(`tag ${tag}: organisation`);
const le = uuidv7();
await db.query(
  `INSERT INTO org.legal_entity (id, code, name, country_code, functional_currency, timezone, holds_stock)
   VALUES ($1,$2,$3,'IN','INR','Asia/Kolkata',true)`,
  [le, `E2E${tag}`, `ENZI e2e ${tag}`],
);
const pan = `EE${String.fromCharCode(65 + (Number.parseInt(tag.slice(-2), 16) % 26))}DE${String(Math.floor(Math.random() * 9000) + 1000)}F`;
const gstin = `27${pan}1Z${String.fromCharCode(65 + Math.floor(Math.random() * 26))}`;
const taxRegistrationId = uuidv7();
await db.query(
  `INSERT INTO org.tax_registration (id, legal_entity_id, tax_type, registration_no, state_code) VALUES ($1,$2,'IN_GST',$3,'27')`,
  [taxRegistrationId, le, gstin],
);
async function location(
  code: string,
  name: string,
  type: string,
  city: string,
  sellable: boolean,
  online = false,
) {
  const id = uuidv7();
  await db.query(
    `INSERT INTO org.location (id, code, name, type, legal_entity_id, tax_registration_id, city, state_code, country_code, is_sellable, is_online_fulfilment)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'27','IN',$8,$9)`,
    [id, code, name, type, le, taxRegistrationId, city, sellable, online],
  );
  return { id, code, name };
}
const wh = await location(`WH-E2E-${tag}`, `E2E Warehouse ${tag}`, 'warehouse', 'Bhiwandi', false, true);
const store = await location(`ST-E2E-${tag}`, `E2E Store ${tag}`, 'store', 'Mumbai', true);
await fiscalYears(le, [
  ['2025-04-01', '2025-26'],
  ['2026-04-01', '2026-27'],
  ['2027-04-01', '2027-28'],
]);
await series('POS_INVOICE', le, `I${tag.slice(-3)}`, {
  gapFree: true,
  taxRegistrationId,
  locationId: store.id,
});
await series('POS_CREDIT_NOTE', le, `C${tag.slice(-3)}`, {
  gapFree: true,
  taxRegistrationId,
  locationId: store.id,
});

/**
 * ENZ-SG is the entity a PO is raised by when the request names none (PoService, the Back Office "New PO" page).
 * Production has it from the cut-over load; an e2e database may not, so it is created once and reused.
 */
let sg = await db.one<{ id: string }>(`SELECT id FROM org.legal_entity WHERE code = 'ENZ-SG'`);
if (!sg) {
  const id = uuidv7();
  await db.query(
    `INSERT INTO org.legal_entity (id, code, name, country_code, functional_currency, timezone, holds_stock)
     VALUES ($1,'ENZ-SG','ENZI Singapore (e2e)','SG','SGD','Asia/Singapore',false) ON CONFLICT DO NOTHING`,
    [id],
  );
  sg = await db.one<{ id: string }>(`SELECT id FROM org.legal_entity WHERE code = 'ENZ-SG'`);
}
const sgId = sg!.id;
await fiscalYears(sgId, [
  ['2026-01-01', '2026'],
  ['2027-01-01', '2027'],
]);
await series('PO', sgId, 'POSG');

// ---------------------------------------------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------------------------------------------
log('users');
const it = await user('it', [{ role: 'IT_ADMIN' }]);
const merch = await user('merch', [{ role: 'MERCHANDISER' }]);
const founder = await user('founder', [{ role: 'FOUNDER' }]);
const fc = await user('fc', [{ role: 'FINANCE_CONTROLLER' }]);
const reviewer = await user('reviewer', [{ role: 'EXTERNAL_REVIEWER' }]);
const designer = await user('designer', [{ role: 'DESIGNER' }]);
const sm = await user('sm', [{ role: 'SOURCING_MANAGER', scopeType: 'legal_entity', scopeId: sgId }]);
const qcm = await user('qcm', [{ role: 'QC_MANAGER' }]);
const insp = await user('insp', [{ role: 'QC_INSPECTOR' }]);
const ecom = await user('ecom', [{ role: 'ECOM_OPS' }]);
const whSup = await user('whsup', [{ role: 'WAREHOUSE_SUPERVISOR', scopeType: 'location', scopeId: wh.id }]);
const whOp = await user('whop', [{ role: 'WAREHOUSE_OPERATOR', scopeType: 'location', scopeId: wh.id }]);
/** Back Office user for the transfer flow: requests and approves (HO), then picks and dispatches (warehouse). */
const transferOps = await user('trf', [
  { role: 'MERCHANDISER' },
  { role: 'WAREHOUSE_SUPERVISOR', scopeType: 'location', scopeId: wh.id },
]);
const cashier = await user('cashier', [{ role: 'STORE_STAFF', scopeType: 'location', scopeId: store.id }]);
const cashierA11y = await user('cashier-a11y', [
  { role: 'STORE_STAFF', scopeType: 'location', scopeId: store.id },
]);

// ---------------------------------------------------------------------------------------------------------------
// Tax: HSN with an approved 5 % / 18 % value-slab rule
// ---------------------------------------------------------------------------------------------------------------
const hsn = await post(
  '/admin/tax/hsn-codes',
  { code: `61${String(Math.floor(Math.random() * 999999)).padStart(6, '0')}`, description: 'Leggings' },
  fc.token,
);
const rule = await post(
  '/admin/tax/rate-rules',
  {
    hsnCodeId: hsn.id,
    effectiveFrom: '2025-01-01',
    unitValueThreshold: '2500',
    rateBelowPct: '5',
    rateAtOrAbovePct: '18',
  },
  fc.token,
);
await approve(rule.approvalRequestId, reviewer);

// ---------------------------------------------------------------------------------------------------------------
// PIM masters and the sellable style (retail ₹1,050, member ₹945; S/M/L)
// ---------------------------------------------------------------------------------------------------------------
log('PIM');
const season = await post(
  '/admin/pim/seasons',
  { code: `E${tag}`, name: `E2E season ${tag}`, startDate: '2026-10-01', endDate: '2027-07-31' },
  merch.token,
);
const women = await db.one<{ id: string }>(`SELECT id FROM pim.category WHERE code = 'WOMEN'`);
const categoryCode = `E2E_${tag}`;
const category = await post(
  '/admin/pim/categories',
  { parentId: women!.id, code: categoryCode, name: `E2E leggings ${tag}` },
  merch.token,
);
const scale = await post(
  '/admin/pim/size-scales',
  {
    code: `E3${tag}`,
    name: 'S-L',
    sizes: ['S', 'M', 'L'].map((c) => ({ code: c, label: c })),
  },
  merch.token,
);
const sizes = await db.query<{ id: string; code: string }>(
  `SELECT id, code FROM pim.size WHERE size_scale_id = $1 ORDER BY sort_order`,
  [scale.id],
);
const colour = await post('/admin/pim/colours', { code: `NV${tag}`, name: 'Midnight Navy' }, merch.token);

/**
 * Style codes sort newest-run-first ("A" + a key that decreases with time), so this run's styles head the lists that
 * are ordered by code and capped (the storefront catalogue reads 100, the Back Office style picker 200).
 */
const sortKey = (2_000_000_000 - Math.floor(Date.now() / 1000)).toString(36).toUpperCase().padStart(6, '0');

/** A style with one colourway in the S/M/L scale. */
async function style(suffix: string, name: string) {
  const st = await post(
    '/admin/pim/styles',
    {
      styleCode: `A${sortKey}${tag}${suffix}`,
      name,
      categoryId: category.id,
      gender: 'women',
      seasonId: season.id,
      sizeScaleId: scale.id,
      hsnCodeId: hsn.id,
    },
    merch.token,
  );
  const col = await post(`/admin/pim/styles/${st.id}/colours`, { colourId: colour.id }, merch.token);
  const full = await get(`/admin/pim/styles/${st.id}`, merch.token);
  return {
    styleId: st.id as string,
    styleCode: st.styleCode as string,
    styleColourId: col.id as string,
    skus: (full.skus as Json[]).map((k) => ({
      id: k.id as string,
      skuCode: k.skuCode as string,
      sizeCode: k.sizeCode as string,
      barcode: k.primaryBarcode as string,
    })),
  };
}
/** Make a style live (PIM's activation path needs images and is tested in PIM), or only its SKUs orderable. */
async function activate(s: { styleId: string; styleColourId: string }, skusOnly = false) {
  if (!skusOnly) {
    await db.query(`UPDATE pim.style SET status = 'active' WHERE id = $1`, [s.styleId]);
    await db.query(`UPDATE pim.style_colour SET status = 'active' WHERE id = $1`, [s.styleColourId]);
  }
  await db.query(`UPDATE pim.sku SET status = 'active' WHERE style_colour_id = $1`, [s.styleColourId]);
}
async function stock(skuId: string, locationId: string, qty: number) {
  await RequestContext.asSystem(() =>
    app.get(StockService).post({
      movementType: 'adjustment_gain',
      skuId,
      locationId,
      stockStatus: 'available',
      qty,
      unitCost: '400',
      sourceType: 'e2e.seed',
      sourceId: uuidv7(),
    }),
  );
}
/** DEV gate for PO lines: a released tech pack and bulk approval (as approveBulk in test/support/src.ts). */
async function bulkApprove(styleColourId: string) {
  await db.query(
    `INSERT INTO dev.tech_pack (id, style_id, version_no, status, released_at)
     SELECT $2, sc.style_id, 1, 'released', now() FROM pim.style_colour sc
     WHERE sc.id = $1 AND NOT EXISTS (SELECT 1 FROM dev.tech_pack t WHERE t.style_id = sc.style_id AND t.status = 'released')`,
    [styleColourId, uuidv7()],
  );
  await RequestContext.asSystem(() => app.get(StyleService).setBulkApproved(styleColourId, true, null));
}

const legging = await style('L', `Studio Legging ${tag}`);
await activate(legging);
for (const [list, price] of [
  ['RETAIL_INR', '1050'],
  ['MEMBER_INR', '945'],
] as const) {
  const pc = await post(
    '/admin/pim/price-changes',
    {
      priceList: list,
      validFrom: '2026-01-01',
      lines: [{ styleColourId: legging.styleColourId, price, mrp: '1050' }],
    },
    merch.token,
  );
  await approve(pc.approvalRequestId, founder);
}
for (const k of legging.skus) {
  await stock(k.id, store.id, 20);
  await stock(k.id, wh.id, 30);
}

// ---------------------------------------------------------------------------------------------------------------
// Tills: two registers at the store (golden flow and accessibility), each with its enrolled device
// ---------------------------------------------------------------------------------------------------------------
log('tills');
async function till(n: number) {
  const dev = await post(
    '/admin/devices',
    { locationId: store.id, deviceType: 'till_pc', label: `E2E till ${n}` },
    it.token,
  );
  const reg = await post(
    '/admin/pos/registers',
    { locationId: store.id, code: `E${n}${tag}`, deviceId: dev.id, cardTerminalRef: `TERM-E2E-${n}` },
    it.token,
  );
  return {
    registerId: reg.id as string,
    registerCode: reg.code as string,
    deviceToken: dev.deviceToken as string,
  };
}
const tillFlow = await till(1);
const tillA11y = await till(2);

// ---------------------------------------------------------------------------------------------------------------
// Sourcing: an approved factory with a payment term and a contact; a bulk-approved style for the PO flow
// ---------------------------------------------------------------------------------------------------------------
log('sourcing');
const term = await post(
  '/admin/src/payment-terms',
  {
    code: `T${tag}`,
    description: '30% on PO, 70% 60 days after B/L',
    lines: [
      { percent: '30', trigger: 'po_date' },
      { percent: '70', trigger: 'bl_date', daysAfter: 60 },
    ],
  },
  sm.token,
);
const supplier = await post(
  '/admin/src/suppliers',
  {
    supplierCode: `AE2E${tag}`,
    legalName: `E2E Factory ${tag}`,
    supplierType: 'factory',
    countryCode: 'VN',
    currency: 'USD',
    paymentTermId: term.id,
    defaultIncoterm: 'FOB',
    sourcingModelDefault: 'factory_sources_fabric',
  },
  sm.token,
);
await http('PATCH', `/admin/src/suppliers/${supplier.id}`, { status: 'approved' }, sm.token);
await post(
  `/admin/src/suppliers/${supplier.id}/contacts`,
  { name: 'Ms Lan', email: `lan.${tag.toLowerCase()}@factory.test`, isPrimary: true },
  sm.token,
);
// Not on sale yet: only its SKUs are orderable (the PO matrix offers active SKUs).
const poStyle = await style('P', `Pace Tee ${tag}`);
await activate(poStyle, true);
await bulkApprove(poStyle.styleColourId);

/** ISO date n days from today (IST). */
function inDays(n: number): string {
  const d = new Date(Date.now() + 5.5 * 3600_000);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------------------------------------------
// QA: an issued PO for a style with a released, measured tech pack; a final inspection planned for the inspector
// ---------------------------------------------------------------------------------------------------------------
log('QA');
const qaStyle = await style('Q', `Flow Tee ${tag}`);
const tp = await post('/admin/dev/tech-packs', { styleId: qaStyle.styleId, notes: 'v1' }, designer.token);
await http(
  'PUT',
  `/admin/dev/tech-packs/${tp.id}/measurements`,
  {
    points: [
      {
        pomCode: 'WAIST_W',
        description: 'Waist width relaxed',
        toleranceMinusCm: '1',
        tolerancePlusCm: '1',
        grading: { baseSize: 'M', baseValueCm: '34', incrementCm: '2' },
      },
    ],
  },
  designer.token,
);
await post(`/admin/dev/tech-packs/${tp.id}/release`, undefined, designer.token);
await bulkApprove(qaStyle.styleColourId);
const qaPo = await post(
  '/admin/src/purchase-orders',
  {
    poType: 'finished_goods',
    supplierId: supplier.id,
    legalEntityId: sgId,
    shipToLocationId: wh.id,
    exFactoryDate: inDays(90),
    matrix: [
      {
        styleColourId: qaStyle.styleColourId,
        unitPrice: '7.5',
        sizes: sizes.map((s) => ({ sizeId: s.id, qty: '100' })),
      },
    ],
  },
  sm.token,
);
const qaSub = await post(`/admin/src/purchase-orders/${qaPo.id}/submit`, undefined, sm.token);
await approve(qaSub.approvalRequestId, founder);
await post(`/admin/src/purchase-orders/${qaPo.id}/issue`, undefined, sm.token);
const qaPoFull = await get(`/admin/src/purchase-orders/${qaPo.id}`, sm.token);
const qaLineM = (qaPoFull.lines as Json[]).find((l) => l.sizeCode === 'M')!;
const inspection = await post(
  '/admin/qa/inspections',
  {
    inspectionType: 'final',
    lines: [{ poLineId: qaLineM.id, lotQty: 100 }],
    inspectorUserId: insp.id,
    actualProductionSite: 'Main plant, line 3',
    scheduledOn: inDays(0),
  },
  qcm.token,
);

const fixture = {
  generatedAt: new Date().toISOString(),
  tag,
  password: PASSWORD,
  legalEntityId: le,
  warehouse: wh,
  store,
  category: { id: category.id as string, code: categoryCode },
  legging,
  poStyle,
  supplier: { id: supplier.id as string, code: supplier.supplierCode as string },
  qa: {
    poId: qaPo.id as string,
    poNo: qaPo.poNo as string,
    inspectionId: inspection.id as string,
    inspectionNo: inspection.inspectionNo as string,
  },
  tills: { flow: tillFlow, a11y: tillA11y },
  users: Object.fromEntries(
    Object.entries({
      merch,
      founder,
      sm,
      qcm,
      insp,
      ecom,
      whSup,
      whOp,
      transferOps,
      cashier,
      cashierA11y,
    }).map(([k, u]) => [k, { id: u.id, email: u.email }]),
  ),
};
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(fixture, null, 2));
log(`wrote ${OUT}`);
await app.close();
