import { execFile } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Fixture, Harness, uniq } from './support/harness.js';

/**
 * Cut-over data load tooling (spec §15 "Migration / cut-over rehearsal"): the CLI in tools/cutover loads the CSV
 * templates through the HTTP API of a running app, is idempotent on natural keys, reports bad rows without loading them,
 * and reconciles source files against the system.
 */
const CLI = fileURLToPath(new URL('../../../tools/cutover/cli.mjs', import.meta.url));
const TEMPLATES = fileURLToPath(new URL('../../../tools/cutover/templates', import.meta.url));

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  out: string;
}

const ean13 = () => {
  const body = `89${String(Math.floor(Math.random() * 1e10)).padStart(10, '0')}`;
  const sum = [...body].reduce((s, c, i) => s + Number(c) * (i % 2 ? 3 : 1), 0);
  return `${body}${(10 - (sum % 10)) % 10}`;
};

const h = new Harness();
let f: Fixture;
let baseUrl: string;
let maker: { id: string; token: string; auth: { Authorization: string } };
let approver: { id: string; token: string };
let dir: string;
const sfx = uniq().slice(-5);
const codes = {
  supplierA: `SUPT${sfx}`,
  supplierB: `SUPD${sfx}`,
  scale: `TOPS${sfx}`,
  black: `BLK${sfx}`,
  navy: `NVY${sfx}`,
  style: `TEE${sfx}`,
  category: `TS${sfx}`,
  season: `S${sfx}`,
  po: `LEGPO-${sfx}`,
  hsnA: `6109${String(Math.floor(Math.random() * 9000) + 1000)}`,
  hsnB: `6104${String(Math.floor(Math.random() * 9000) + 1000)}`,
};

function cli(args: string[], withApprover = true): Promise<Run> {
  const out = mkdtempSync(join(tmpdir(), 'cutover-run-'));
  return new Promise((done) => {
    execFile(
      process.execPath,
      [CLI, ...args, '--out', out],
      {
        env: {
          PATH: process.env.PATH,
          CUTOVER_API_URL: baseUrl,
          CUTOVER_MAKER_TOKEN: maker.token,
          ...(withApprover ? { CUTOVER_APPROVER_TOKEN: approver.token } : {}),
        },
        timeout: 120_000,
      },
      (err, stdout, stderr) =>
        done({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr, out }),
    );
  });
}

const summary = (r: Run) =>
  JSON.parse(readFileSync(join(r.out, 'summary.json'), 'utf8')) as {
    entity: string;
    rows: number;
    errorRows: number;
    alreadyLoaded: number;
    toLoad: number;
    loaded: number;
    failed: number;
    pendingApproval: number;
  }[];

const count = async (sql: string, params: unknown[]) =>
  Number((await h.db.one<{ n: string }>(sql, params))!.n);

async function snapshot(styleCode: string, poNo: string, locs: string[]) {
  return {
    styles: await count(`SELECT count(*) AS n FROM pim.style WHERE style_code = $1`, [styleCode]),
    skus: await count(
      `SELECT count(*) AS n FROM pim.sku k JOIN pim.style_colour x ON x.id = k.style_colour_id
       JOIN pim.style s ON s.id = x.style_id WHERE s.style_code = $1`,
      [styleCode],
    ),
    priceItems: await count(
      `SELECT count(*) AS n FROM pim.price_list_item i JOIN pim.style_colour x ON x.id = i.style_colour_id
       JOIN pim.style s ON s.id = x.style_id WHERE s.style_code = $1`,
      [styleCode],
    ),
    priceChanges: await count(
      `SELECT count(DISTINCT l.price_change_id) AS n FROM pim.price_change_line l JOIN pim.style_colour x ON x.id = l.style_colour_id
       JOIN pim.style s ON s.id = x.style_id WHERE s.style_code = $1`,
      [styleCode],
    ),
    pos: await count(`SELECT count(*) AS n FROM src.purchase_order WHERE po_no = $1`, [poNo]),
    suppliers: await count(`SELECT count(*) AS n FROM src.supplier WHERE supplier_code = ANY($1)`, [
      [codes.supplierA, codes.supplierB],
    ]),
    banks: await count(
      `SELECT count(*) AS n FROM src.supplier_bank_account b JOIN src.supplier s ON s.id = b.supplier_id
       WHERE s.supplier_code = ANY($1)`,
      [[codes.supplierA, codes.supplierB]],
    ),
    adjustments: await count(`SELECT count(*) AS n FROM inv.adjustment WHERE location_id = ANY($1)`, [locs]),
    movements: await count(`SELECT count(*) AS n FROM inv.stock_movement WHERE location_id = ANY($1)`, [
      locs,
    ]),
  };
}

beforeAll(async () => {
  await h.start();
  await h.app.listen(0, '127.0.0.1');
  const port = (h.app.getHttpServer().address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}/api/v1`;
  f = await h.org();
  maker = await h.user([{ role: 'CUTOVER_LOADER' }]);
  approver = await h.user([
    { role: 'FOUNDER' },
    { role: 'FINANCE_CONTROLLER' },
    { role: 'HO_INVENTORY_CONTROLLER' },
    { role: 'EXTERNAL_REVIEWER' },
  ]);
  // Range prerequisites (set up in the Back Office before cut-over): a season and a leaf category.
  const season = await h
    .http()
    .post('/api/v1/admin/pim/seasons')
    .set(maker.auth)
    .send({ code: codes.season, name: `Season ${sfx}`, startDate: '2027-02-01', endDate: '2027-09-30' });
  expect(season.status).toBe(201);
  const cat = await h
    .http()
    .post('/api/v1/admin/pim/categories')
    .set(maker.auth)
    .send({ code: codes.category, name: `Tees ${sfx}` });
  expect(cat.status).toBe(201);

  // The templates, with codes made unique for this run and fixture locations / entities in place of the examples.
  const org = await h.db.query<{ id: string; code: string }>(
    `SELECT id, code FROM org.location WHERE id = ANY($1)
     UNION ALL SELECT id, code FROM org.legal_entity WHERE id = $2`,
    [[f.locations.wh, f.locations.mum], f.legalEntities.sg],
  );
  const codeOf = (id: string) => org.find((o) => o.id === id)!.code;
  const map: [string, string][] = [
    ['SUP-TIRUPUR1', codes.supplierA],
    ['SUP-DHAKA1', codes.supplierB],
    ['TOPS-SM', codes.scale],
    ['BLK', codes.black],
    ['NVY', codes.navy],
    ['TEE001', codes.style],
    ['TEES', codes.category],
    ['SS27', codes.season],
    ['LEG-PO-0001', codes.po],
    ['61091000', codes.hsnA],
    ['61046200', codes.hsnB],
    ['8901234500019', ean13()],
    ['8901234500026', ean13()],
    ['ENZ-SG', codeOf(f.legalEntities.sg)],
    ['WH-BHIWANDI', codeOf(f.locations.wh)],
    ['ST-MUMBAI', codeOf(f.locations.mum)],
  ];
  dir = mkdtempSync(join(tmpdir(), 'cutover-csv-'));
  for (const file of readdirSync(TEMPLATES)) {
    let text = readFileSync(join(TEMPLATES, file), 'utf8');
    for (const [from, to] of map)
      text = text.replace(new RegExp(`(^|,)${from.replace(/[-]/g, '\\-')}(?=,|$)`, 'gm'), `$1${to}`);
    writeFileSync(join(dir, file), text);
  }
});

afterAll(() => h.stop());

describe('cut-over loader (spec §15)', () => {
  it('dry run validates every template and writes nothing', async () => {
    const r = await cli(['load', 'all', '--dir', dir]);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    const s = summary(r);
    expect(s.map((x) => x.entity)).toEqual([
      'hsn',
      'suppliers',
      'size-scales',
      'colours',
      'styles',
      'barcodes',
      'prices',
      'in-flight-pos',
      'opening-stock',
    ]);
    for (const x of s) {
      expect(x.errorRows, x.entity).toBe(0);
      expect(x.rows, x.entity).toBe(2);
      expect(x.loaded, x.entity).toBe(0);
    }
    expect((await snapshot(codes.style, codes.po, [f.locations.wh, f.locations.mum])).styles).toBe(0);
    expect(
      await count(`SELECT count(*) AS n FROM src.supplier WHERE supplier_code = $1`, [codes.supplierA]),
    ).toBe(0);
  });

  it('loads every template through the API with maker-checker approvals, and the reconciliation matches', async () => {
    const r = await cli(['load', 'all', '--dir', dir, '--apply']);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    for (const x of summary(r)) {
      expect(x.errorRows, x.entity).toBe(0);
      expect(x.failed, x.entity).toBe(0);
      expect(x.pendingApproval, x.entity).toBe(0);
      expect(x.loaded, x.entity).toBe(x.toLoad);
    }
    const locs = [f.locations.wh, f.locations.mum];
    const snap = await snapshot(codes.style, codes.po, locs);
    expect(snap).toMatchObject({ styles: 1, skus: 4, priceItems: 2, priceChanges: 2, pos: 1, suppliers: 2 });
    expect(snap.banks).toBe(2);
    expect(snap.adjustments).toBe(2);

    // Suppliers and the PO are flagged legacy_capture [OD-46]; bank details active, verified by the approver.
    const sup = await h.db.query<{
      legacy_capture: boolean;
      status: string;
      bank: string;
      verified_by: string;
    }>(
      `SELECT s.legacy_capture, s.status, b.status AS bank, b.verified_by FROM src.supplier s
       JOIN src.supplier_bank_account b ON b.supplier_id = s.id WHERE s.supplier_code = ANY($1)`,
      [[codes.supplierA, codes.supplierB]],
    );
    expect(sup).toHaveLength(2);
    for (const s of sup)
      expect(s).toEqual({
        legacy_capture: true,
        status: 'approved',
        bank: 'active',
        verified_by: approver.id,
      });
    const po = await h.db.one<{ legacy_capture: boolean; status: string; total_amount: string }>(
      `SELECT legacy_capture, status, total_amount FROM src.purchase_order WHERE po_no = $1`,
      [codes.po],
    );
    expect(po).toMatchObject({ legacy_capture: true, status: 'issued' });
    expect(Number(po!.total_amount)).toBe(3360); // (300 + 500) x 4.20

    // Every approval the load raised was requested by the loader and decided by the approver (maker-checker).
    const decisions = await h.db.query<{ policy: string; requested_by: string; decided_by: string }>(
      `SELECT p.code AS policy, r.requested_by, d.decided_by FROM wf.approval_request r
       JOIN wf.approval_policy p ON p.id = r.policy_id JOIN wf.approval_decision d ON d.request_id = r.id
       WHERE r.requested_by = $1`,
      [maker.id],
    );
    expect(new Set(decisions.map((d) => d.policy))).toEqual(
      new Set(['TAX_CONFIG_CHANGE', 'SUPPLIER_BANK_CHANGE', 'PRICE_CHANGE', 'STOCK_ADJUSTMENT']),
    );
    for (const d of decisions) expect(d.decided_by).toBe(approver.id);

    // Opening stock is valued at the cut-over unit cost, with reason OPENING_STOCK.
    const moves = await h.db.query<{ qty: string; unit_cost: string; value: string; code: string }>(
      `SELECT m.qty, m.unit_cost, m.value, rc.code FROM inv.stock_movement m JOIN org.reason_code rc ON rc.id = m.reason_code_id
       WHERE m.location_id = ANY($1) ORDER BY m.qty`,
      [locs],
    );
    expect(moves.map((m) => [Number(m.qty), Number(m.unit_cost), Number(m.value), m.code])).toEqual([
      [12, 380, 4560, 'OPENING_STOCK'],
      [40, 380, 15200, 'OPENING_STOCK'],
    ]);

    // RESTRICTED bank numbers never reach the run's reports or log.
    for (const file of readdirSync(r.out)) {
      const text = readFileSync(join(r.out, file), 'utf8');
      expect(text).not.toContain('000123456789');
      expect(text).not.toContain('1011100012345');
    }

    const rec = await cli(['reconcile', '--dir', dir]);
    expect(rec.stderr).toBe('');
    expect(rec.stdout).toContain('All checks match');
    expect(rec.code).toBe(0);
    const report = readFileSync(join(rec.out, 'reconciliation.csv'), 'utf8');
    expect(report).toContain(`in-flight-pos,${codes.po},open value,3360.0000,3360.0000,MATCH`);
    expect(report).toMatch(/opening-stock,[^,]+,value posted,15200\.0000,15200\.0000,MATCH/);
    expect(report).not.toContain('MISMATCH');
  });

  it('a re-run skips everything already loaded and creates no duplicates', async () => {
    const locs = [f.locations.wh, f.locations.mum];
    const before = await snapshot(codes.style, codes.po, locs);
    const r = await cli(['load', 'all', '--dir', dir, '--apply']);
    expect(r.code).toBe(0);
    for (const x of summary(r)) {
      expect(x.alreadyLoaded, x.entity).toBeGreaterThan(0);
      expect(x.toLoad, x.entity).toBe(0);
      expect(x.loaded, x.entity).toBe(0);
    }
    expect(await snapshot(codes.style, codes.po, locs)).toEqual(before);
    const rec = await cli(['reconcile', '--dir', dir]);
    expect(rec.code).toBe(0);
  });

  it('reports a bad row in the error file and does not load it; the good rows are unaffected', async () => {
    const bad = mkdtempSync(join(tmpdir(), 'cutover-bad-'));
    for (const file of readdirSync(dir)) copyFileSync(join(dir, file), join(bad, file));
    const badStyle = `BAD${sfx}`;
    // Line 4: gender "kids" is not allowed. Line 4 of opening stock: an unknown location.
    writeFileSync(
      join(bad, 'styles.csv'),
      `${readFileSync(join(bad, 'styles.csv'), 'utf8')}${badStyle},Broken Tee,${codes.category},kids,${codes.season},,${codes.scale},,,${codes.black},\n`,
    );
    writeFileSync(
      join(bad, 'opening_stock.csv'),
      `${readFileSync(join(bad, 'opening_stock.csv'), 'utf8')}NO-SUCH-LOC,,${codes.style},${codes.black},S,available,5,380.00\n`,
    );
    const locs = [f.locations.wh, f.locations.mum];
    const before = await snapshot(codes.style, codes.po, locs);
    const r = await cli(['load', 'all', '--dir', bad, '--apply']);
    expect(r.code).toBe(1);
    const s = summary(r);
    expect(s.find((x) => x.entity === 'styles')).toMatchObject({
      rows: 3,
      errorRows: 1,
      alreadyLoaded: 1,
      loaded: 0,
    });
    expect(s.find((x) => x.entity === 'opening-stock')).toMatchObject({ rows: 3, errorRows: 1, loaded: 0 });
    const styleErrors = readFileSync(join(r.out, 'styles.errors.csv'), 'utf8').trim().split('\n');
    expect(styleErrors).toHaveLength(2); // header + the bad row
    expect(styleErrors[1]).toMatch(new RegExp(`^4,${badStyle},"?gender ""?kids""? must be one of`));
    const stockErrors = readFileSync(join(r.out, 'opening-stock.errors.csv'), 'utf8');
    expect(stockErrors).toContain('location_code NO-SUCH-LOC does not exist');
    expect(await count(`SELECT count(*) AS n FROM pim.style WHERE style_code = $1`, [badStyle])).toBe(0);
    expect(await snapshot(codes.style, codes.po, locs)).toEqual(before);

    // Reconciling the bad files flags the row that is in the source but not in the system.
    const rec = await cli(['reconcile', '--dir', bad]);
    expect(rec.code).toBe(1);
    expect(readFileSync(join(rec.out, 'reconciliation.csv'), 'utf8')).toContain(
      'styles,all,styles,2,1,MISMATCH',
    );
  });

  it('INV: a unit cost is required on OPENING_STOCK adjustment lines and refused on any other reason', async () => {
    const sku = await h.db.one<{ id: string }>(`SELECT id FROM pim.sku WHERE sku_code = $1`, [
      `${codes.style}-${codes.black}-S`,
    ]);
    const post = (body: object) => h.http().post('/api/v1/admin/inv/adjustments').set(maker.auth).send(body);
    const line = { skuId: sku!.id, qtyDelta: 3 };
    const base = { locationId: f.locations.del, note: 'test' };
    const noCost = await post({ ...base, reasonCode: 'OPENING_STOCK', lines: [line] });
    expect(noCost.status).toBe(422);
    expect(noCost.body.code).toBe('INV_OPENING_STOCK_LINE');
    const negative = await post({
      ...base,
      reasonCode: 'OPENING_STOCK',
      lines: [{ ...line, qtyDelta: -3, unitCost: '10' }],
    });
    expect(negative.body.code).toBe('INV_OPENING_STOCK_LINE');
    const other = await post({ ...base, reasonCode: 'FOUND', lines: [{ ...line, unitCost: '10' }] });
    expect(other.status).toBe(422);
    expect(other.body.code).toBe('INV_UNIT_COST_NOT_ALLOWED');
  });

  it('without an approver the requests stay pending and the run says so', async () => {
    const only = mkdtempSync(join(tmpdir(), 'cutover-pending-'));
    const colour = `GRN${sfx}`;
    writeFileSync(
      join(only, 'colours.csv'),
      `colour_code,colour_name,colour_family,hex\n${colour},Olive,Green,#556B2F\n`,
    );
    writeFileSync(
      join(only, 'prices.csv'),
      `price_list,style_code,colour_code,size_code,price,mrp,valid_from\nRETAIL_INR,${codes.style},${codes.navy},M,1599.00,,2027-07-01\n`,
    );
    const r = await cli(['load', 'all', '--dir', only, '--apply'], false);
    expect(r.code).toBe(0);
    expect(summary(r).find((x) => x.entity === 'prices')).toMatchObject({ loaded: 1, pendingApproval: 1 });
    const pc = await h.db.one<{ status: string }>(
      `SELECT pc.status FROM pim.price_change pc JOIN pim.price_change_line l ON l.price_change_id = pc.id
       JOIN pim.sku k ON k.id = l.sku_id WHERE k.sku_code = $1`,
      [`${codes.style}-${codes.navy}-M`],
    );
    expect(pc?.status).toBe('pending_approval');
    // Resuming with the approver approves the pending change instead of proposing a second one.
    const again = await cli(['load', 'prices', '--dir', only, '--apply']);
    expect(again.code).toBe(0);
    const rows = await h.db.query<{ status: string }>(
      `SELECT pc.status FROM pim.price_change pc JOIN pim.price_change_line l ON l.price_change_id = pc.id
       JOIN pim.sku k ON k.id = l.sku_id WHERE k.sku_code = $1`,
      [`${codes.style}-${codes.navy}-M`],
    );
    expect(rows.map((x) => x.status)).toEqual(['approved']);
  });
});
