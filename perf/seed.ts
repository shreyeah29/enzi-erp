/**
 * Performance dataset (spec §15 "Performance"). Builds, against DATABASE_URL, the data the k6 scripts in perf/ need:
 *
 * - 1 IN legal entity with its GSTIN, 1 online-fulfilment warehouse and 4 stores, open fiscal periods, gap-free POS
 *   invoice / credit-note series per store;
 * - 12 registers (3 per store), each with an enrolled till device, a staff user and an open session;
 * - about 5,000 SKUs (100 styles × 10 colours × 5 sizes) with an approved HSN slab rule, approved RETAIL and MEMBER
 *   prices, stock at the warehouse and stores, and min / max norms at all 4 stores;
 * - signed-in storefront customers for checkout;
 * - a merchandiser (replenishment runs) and a founder (morning dashboard).
 *
 * It boots the real app in-process from apps/api/dist (build it first) on an ephemeral port and goes through the HTTP
 * API exactly as the e2e support helpers in apps/api/test/support do. Only what those helpers also do directly is done
 * directly: user rows (no user-admin API yet issues passwords), organisation rows, activation flags and stock receipts
 * through StockService (an adjustment gain, as `seedStock` does).
 *
 * Output: perf/.data/fixture.json (git-ignored), read by the k6 scripts.
 *
 * Run from apps/api (Node 22 strips the types):
 *   node --experimental-strip-types ../../perf/seed.ts
 * Environment: DATABASE_URL (required); JWT_SECRET and DATA_ENCRYPTION_KEY must match the API under test.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, '../apps/api/dist');

// Development-only defaults, identical to perf/README.md. Tokens issued here must verify on the API under test.
process.env.NODE_ENV ??= 'test'; // quiet logger (errors only)
process.env.PROCESS_ROLE = 'api';
process.env.JWT_SECRET ??= 'dev-perf-jwt-secret-0123456789abcdef0123456789';
process.env.DATA_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64');
process.env.FILE_STORAGE_DIR ??= resolve(here, '.data/files');
// Staff access tokens must outlive a full perf session (default 15 minutes).
process.env.ACCESS_TOKEN_TTL_SECONDS ??= String(8 * 3600);
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');

const STYLES = Number(process.env.PERF_STYLES ?? 100);
const COLOURS = 10;
const SIZES = ['XS', 'S', 'M', 'L', 'XL'];
const STORES = 4;
const TILLS_PER_STORE = 3;
const CUSTOMERS = Number(process.env.PERF_CUSTOMERS ?? 60);
/** SKUs sold at the tills (deep store stock) and online (deep warehouse stock); the rest carry normal stock. */
const POS_HOT = 250;
const ONLINE_HOT = 250;
const PASSWORD = 'Correct-Horse-Battery-9';

const { createApp } = await import(`${dist}/bootstrap.js`);
const { Db } = await import(`${dist}/platform/db/db.js`);
const { AuthService } = await import(`${dist}/platform/iam/auth.service.js`);
const { RequestContext } = await import(`${dist}/platform/context/request-context.js`);
const { StockService } = await import(`${dist}/modules/inv/index.js`);
const { uuidv7 } = await import(resolve(here, '../packages/domain-kernel/dist/index.js'));

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type User = { id: string; email: string; token: string };

const t0 = Date.now();
const log = (m: string) => console.log(`[seed +${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
const tag = randomUUID().replace(/-/g, '').slice(-6).toUpperCase();

const app = await createApp({ startWorker: false });
await app.listen(0, '127.0.0.1');
const base = `${await app.getUrl()}/api/v1`.replace('[::1]', '127.0.0.1');
const db = app.get(Db);

async function http(method: string, path: string, body: unknown, token?: string, extra: Json = {}) {
  const res = await fetch(`${base}${path}`, {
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
  const json = text ? JSON.parse(text) : {};
  if (res.status >= 300) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 500)}`);
  return json as Json;
}
const post = (p: string, b: unknown, t?: string, x?: Json) => http('POST', p, b, t, x);

/** Run fn over items with at most `n` in flight. */
async function pool<T, R>(items: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Users (as Harness.user does)
// ---------------------------------------------------------------------------------------------------------------
const hashed: string = await app.get(AuthService).hashPassword(PASSWORD);
let userSeq = 0;
async function user(roles: { role: string; scopeType?: string; scopeId?: string }[]): Promise<User> {
  const id = uuidv7();
  const email = `perf-${tag}-${++userSeq}@perf.enzi`.toLowerCase();
  await db.query(
    `INSERT INTO iam."user" (id, email, display_name, password_hash, status, mfa_required) VALUES ($1,$2,$3,$4,'active',false)`,
    [id, email, email, hashed],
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

// ---------------------------------------------------------------------------------------------------------------
// Organisation (as Harness.org does, with 4 stores)
// ---------------------------------------------------------------------------------------------------------------
log(`tag ${tag}: organisation`);
const le = uuidv7();
await db.query(
  `INSERT INTO org.legal_entity (id, code, name, country_code, functional_currency, timezone, holds_stock)
   VALUES ($1,$2,$3,'IN','INR','Asia/Kolkata',true)`,
  [le, `PF${tag}`, `ENZI perf ${tag}`],
);
const pan = `PF${String.fromCharCode(65 + (Number.parseInt(tag.slice(-2), 16) % 26))}DE${String(Math.floor(Math.random() * 9000) + 1000)}F`;
const gstin = `27${pan}1Z${String.fromCharCode(65 + Math.floor(Math.random() * 26))}`;
const taxRegistrationId = uuidv7();
await db.query(
  `INSERT INTO org.tax_registration (id, legal_entity_id, tax_type, registration_no, state_code) VALUES ($1,$2,'IN_GST',$3,'27')`,
  [taxRegistrationId, le, gstin],
);
async function location(code: string, type: string, city: string, sellable: boolean, online = false) {
  const id = uuidv7();
  await db.query(
    `INSERT INTO org.location (id, code, name, type, legal_entity_id, tax_registration_id, city, state_code, country_code, is_sellable, is_online_fulfilment)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'27','IN',$8,$9)`,
    [id, `${code}-${tag}`, `${code} ${tag}`, type, le, taxRegistrationId, city, sellable, online],
  );
  return id;
}
const wh = await location('WH', 'warehouse', 'Bhiwandi', false, true);
const storeCities = ['Mumbai', 'Delhi', 'Bengaluru', 'Pune'];
const stores: string[] = [];
for (let i = 0; i < STORES; i++)
  stores.push(await location(`ST${i + 1}`, 'store', storeCities[i] ?? `City ${i + 1}`, true));
for (const [fyStart, fy] of [
  ['2025-04-01', '2025-26'],
  ['2026-04-01', '2026-27'],
  ['2027-04-01', '2027-28'],
] as const) {
  for (let m = 0; m < 12; m++) {
    const start = new Date(`${fyStart}T00:00:00Z`);
    const a = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + m, 1));
    const b = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + m + 1, 0));
    await db.query(
      `INSERT INTO org.fiscal_period (id, legal_entity_id, fiscal_year, period_no, start_date, end_date) VALUES ($1,$2,$3,$4,$5,$6)`,
      [uuidv7(), le, fy, m + 1, a.toISOString().slice(0, 10), b.toISOString().slice(0, 10)],
    );
  }
  for (const [s, loc] of stores.entries())
    for (const [docType, p] of [
      ['POS_INVOICE', 'I'],
      ['POS_CREDIT_NOTE', 'C'],
    ] as const)
      await db.query(
        `INSERT INTO org.number_series (id, doc_type, legal_entity_id, tax_registration_id, location_id, fiscal_year, prefix, gap_free)
         VALUES ($1,$2,$3,$4,$5,$6,$7,true) ON CONFLICT DO NOTHING`,
        [uuidv7(), docType, le, taxRegistrationId, loc, fy, `${p}${s + 1}${tag.slice(-2)}${fy.slice(2, 4)}-`],
      );
}

// ---------------------------------------------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------------------------------------------
log('users');
const merch = await user([{ role: 'MERCHANDISER' }]);
const founder = await user([{ role: 'FOUNDER' }]);
const fc = await user([{ role: 'FINANCE_CONTROLLER' }]);
const it = await user([{ role: 'IT_ADMIN' }]);
const reviewer = await user([{ role: 'EXTERNAL_REVIEWER' }]);
const approve = (approvalRequestId: string, u: User) =>
  post(`/admin/approvals/${approvalRequestId}/decision`, { decision: 'approve' }, u.token);

// ---------------------------------------------------------------------------------------------------------------
// Tax: HSN with an approved 5 % / 18 % value-slab rule (as posWorld does)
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
// PIM: season, category, 5-size scale, 10 colours, 100 styles × 10 colourways = 5,000 SKUs
// ---------------------------------------------------------------------------------------------------------------
log('PIM masters');
const s5 = tag.slice(-5);
const season = await post(
  '/admin/pim/seasons',
  { code: `PF${s5}`, name: 'Perf season', startDate: '2026-10-01', endDate: '2027-03-31' },
  merch.token,
);
const root = await db.one<{ id: string }>(`SELECT id FROM pim.category WHERE code = 'WOMEN'`);
const category = await post(
  '/admin/pim/categories',
  { parentId: root!.id, code: `PF_${s5}`, name: 'Perf leggings' },
  merch.token,
);
const scale = await post(
  '/admin/pim/size-scales',
  { code: `PF5${s5}`, name: 'XS-XL', sizes: SIZES.map((c) => ({ code: c, label: c })) },
  merch.token,
);
const colourIds: string[] = [];
for (let c = 0; c < COLOURS; c++)
  colourIds.push(
    (await post('/admin/pim/colours', { code: `C${c}${s5}`.slice(0, 10), name: `Colour ${c}` }, merch.token))
      .id,
  );

log(`${STYLES} styles × ${COLOURS} colourways`);
type Sku = { id: string; barcode: string; styleColourId: string };
const colourways: string[] = [];
const styleIds: string[] = [];
const skus: Sku[] = [];
await pool(
  Array.from({ length: STYLES }, (_, i) => i),
  6,
  async (i) => {
    const st = await post(
      '/admin/pim/styles',
      {
        styleCode: `PF${s5}${String(i).padStart(3, '0')}`,
        name: `Perf Legging ${i}`,
        categoryId: category.id,
        gender: 'women',
        seasonId: season.id,
        sizeScaleId: scale.id,
        hsnCodeId: hsn.id,
      },
      merch.token,
    );
    styleIds.push(st.id);
    for (const colourId of colourIds) {
      const col = await post(`/admin/pim/styles/${st.id}/colours`, { colourId }, merch.token);
      colourways.push(col.id);
      for (const k of col.skus as { id: string; barcode: string }[])
        skus.push({ id: k.id, barcode: k.barcode, styleColourId: col.id });
    }
  },
);
log(`${skus.length} SKUs; activating and pricing`);
await db.query(`UPDATE pim.style SET status = 'active' WHERE id = ANY($1::uuid[])`, [styleIds]);
await db.query(`UPDATE pim.style_colour SET status = 'active' WHERE id = ANY($1::uuid[])`, [colourways]);
await db.query(`UPDATE pim.sku SET status = 'active' WHERE style_colour_id = ANY($1::uuid[])`, [colourways]);
for (const [list, price] of [
  ['RETAIL_INR', '1050'],
  ['MEMBER_INR', '945'],
] as const) {
  for (let i = 0; i < colourways.length; i += 250) {
    const pc = await post(
      '/admin/pim/price-changes',
      {
        priceList: list,
        validFrom: '2026-01-01',
        lines: colourways.slice(i, i + 250).map((styleColourId) => ({ styleColourId, price, mrp: '1050' })),
      },
      merch.token,
    );
    await approve(pc.approvalRequestId, founder);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Stock (StockService adjustment gains, as seedStock does) and norms
// ---------------------------------------------------------------------------------------------------------------
// Deterministic spread: store stock 0..6 against min 2 / max 6, so roughly 3 in 7 store-SKUs need replenishment.
const storeQty = (i: number, s: number) => (i * 7 + s * 3) % 7;
const moves: Json[] = [];
for (const [i, k] of skus.entries()) {
  const whQty = i >= POS_HOT && i < POS_HOT + ONLINE_HOT ? 5000 : 30;
  moves.push({ skuId: k.id, locationId: wh, qty: whQty });
  for (const [s, loc] of stores.entries()) {
    const q = i < POS_HOT ? 2000 : storeQty(i, s);
    if (q > 0) moves.push({ skuId: k.id, locationId: loc, qty: q });
  }
}
log(`stock: ${moves.length} receipts`);
const stock = app.get(StockService);
// Create each location's default bin first: concurrent first postings would race to create it.
for (const loc of [wh, ...stores]) await RequestContext.asSystem(() => stock.defaultBin(loc));
const batches: Json[][] = [];
for (let i = 0; i < moves.length; i += 500) batches.push(moves.slice(i, i + 500));
await pool(batches, 4, (b) =>
  RequestContext.asSystem(() =>
    stock.postMovements(
      b.map((m) => ({
        movementType: 'adjustment_gain',
        skuId: m.skuId,
        locationId: m.locationId,
        stockStatus: 'available',
        qty: m.qty,
        unitCost: '400',
        sourceType: 'perf.seed',
        sourceId: uuidv7(),
      })),
    ),
  ),
);
log('norms (min 2 / max 6 at every store)');
// 1,000 per request: the schema allows 5,000 items, but the JSON body limit (100 kB) does not (see the perf report).
for (let i = 0; i < skus.length; i += 1000)
  await http(
    'PUT',
    '/admin/rpl/stock-norms',
    {
      locationIds: stores,
      validFrom: '2026-01-01',
      items: skus.slice(i, i + 1000).map((k) => ({ skuId: k.id, minQty: 2, maxQty: 6 })),
    },
    merch.token,
  );
for (const s of stores)
  await http('PUT', '/admin/rpl/store-sources', { storeLocationId: s, sourceLocationId: wh }, merch.token);

// ---------------------------------------------------------------------------------------------------------------
// Tills: device, register, staff user, open session (as register() and openSession() do)
// ---------------------------------------------------------------------------------------------------------------
log(`${STORES * TILLS_PER_STORE} tills`);
const tills: Json[] = [];
for (const [s, loc] of stores.entries()) {
  for (let t = 0; t < TILLS_PER_STORE; t++) {
    const dev = await post(
      '/admin/devices',
      { locationId: loc, deviceType: 'till_pc', label: `Till ${t + 1}` },
      it.token,
    );
    const reg = await post(
      '/admin/pos/registers',
      {
        locationId: loc,
        code: `P${s + 1}${t + 1}${s5}`.slice(0, 10),
        deviceId: dev.id,
        cardTerminalRef: `TERM-${t}`,
      },
      it.token,
    );
    const staff = await user([{ role: 'STORE_STAFF', scopeType: 'location', scopeId: loc }]);
    const session = await post(
      `/store/pos/registers/${reg.id}/sessions/open`,
      { openingFloat: '2000' },
      staff.token,
      { 'x-device-token': dev.deviceToken },
    );
    tills.push({
      locationId: loc,
      registerId: reg.id,
      deviceToken: dev.deviceToken,
      sessionId: session.id,
      token: staff.token,
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Storefront customers (customer_login OTP; the code is read from the logged message, as otpCode() does)
// ---------------------------------------------------------------------------------------------------------------
log(`${CUSTOMERS} storefront customers`);
const customers = await pool(
  Array.from({ length: CUSTOMERS }, (_, i) => i),
  4,
  async (i) => {
    const phone = `+9198${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}${String(i % 100).padStart(2, '0')}`;
    const r = await post('/commerce/auth/otp/request', { phone, purpose: 'customer_login' });
    const m = await db.one<{ rendered_body: string }>(
      `SELECT rendered_body FROM msg.message WHERE related_type = 'iam.otp_challenge' AND related_id = $1`,
      [r.challengeId],
    );
    const code = /(\d{6})/.exec(m?.rendered_body ?? '')?.[1];
    if (!code) throw new Error(`no OTP message for ${r.challengeId}`);
    const v = await post('/commerce/auth/otp/verify', {
      phone,
      challengeId: r.challengeId,
      code,
      firstName: 'Perf',
      lastName: `Customer ${i}`,
    });
    return { token: v.customerToken as string };
  },
);

const fixture = {
  generatedAt: new Date().toISOString(),
  tag,
  databaseUrlHost: new URL(process.env.DATABASE_URL!).host,
  warehouseId: wh,
  storeIds: stores,
  legalEntityId: le,
  counts: {
    styles: styleIds.length,
    colourways: colourways.length,
    skus: skus.length,
    norms: skus.length * STORES,
  },
  tills,
  /** Deep store stock at every store. */
  posSkus: skus.slice(0, POS_HOT).map((k) => ({ id: k.id, barcode: k.barcode })),
  /** Deep warehouse stock (online fulfilment). */
  onlineSkus: skus.slice(POS_HOT, POS_HOT + ONLINE_HOT).map((k) => k.id),
  customers,
  tokens: { merchandiser: merch.token, founder: founder.token, itAdmin: it.token },
};
const out = resolve(here, '.data/fixture.json');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(fixture, null, 2));
log(`wrote ${out}`);
await app.close();
