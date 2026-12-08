// Runs one loader over its CSV file: validate the whole file, plan (what is already loaded), then load the valid units
// that are not loaded yet. Writes `<entity>.errors.csv`, appends to `load-log.jsonl` and returns a summary.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readCsv, writeCsv } from './csv.mjs';

/** Replace RESTRICTED values (bank account numbers, IBANs) before anything is written to a report or log. */
export function redact(loader, data) {
  const out = { ...data };
  for (const f of loader.restricted ?? []) if (out[f]) out[f] = `****${String(out[f]).slice(-4)}`;
  return out;
}

/** Group records into load units by the loader's natural key (a style, a PO, a size scale, one supplier...). */
function units(loader, records) {
  const map = new Map();
  for (const r of records) {
    const key = loader.key(r.data);
    if (!map.has(key)) map.set(key, { key, records: [] });
    map.get(key).records.push(r);
  }
  return [...map.values()];
}

/**
 * @param {object} loader  see loaders/index.mjs for the contract
 * @param {import('./context.mjs').Context} ctx
 * @param {{ dir: string, out: string, strict: boolean }} opts
 */
export async function runLoader(loader, ctx, opts) {
  const path = join(opts.dir, loader.file);
  const summary = {
    entity: loader.entity,
    file: loader.file,
    mode: ctx.apply ? 'apply' : 'dry-run',
    rows: 0,
    units: 0,
    errorRows: 0,
    alreadyLoaded: 0,
    toLoad: 0,
    loaded: 0,
    failed: 0,
    pendingApproval: 0,
  };
  if (!existsSync(path)) return { ...summary, skipped: 'file not found' };
  const log = (e) => ctx.log({ entity: loader.entity, ...e });
  const { headers, records } = readCsv(path);
  summary.rows = records.length;
  const errors = []; // { line, key, error, data }
  const fail = (recs, key, msg) => {
    for (const r of recs) errors.push({ line: r.line, key, error: msg, data: r.data });
  };

  // 1. Header check: a missing column is fatal for the whole file.
  const missing = loader.headers.filter((h) => !headers.includes(h));
  if (missing.length) {
    fail(records.length ? records : [{ line: 1, data: {} }], '', `missing columns: ${missing.join(', ')}`);
    writeErrors(loader, opts.out, errors);
    return { ...summary, errorRows: records.length, fatal: `missing columns: ${missing.join(', ')}` };
  }

  // 2. Validate every unit (field rules and references, read through the API).
  const all = units(loader, records);
  summary.units = all.length;
  const valid = [];
  for (const u of all) {
    const rowErrs = [];
    for (const r of u.records) {
      if (r.extraCells) rowErrs.push({ r, msg: 'more cells than headers' });
      for (const h of loader.required ?? []) if (!r.data[h]) rowErrs.push({ r, msg: `${h} is required` });
    }
    let unitErrs = [];
    if (!rowErrs.length) {
      try {
        unitErrs = await loader.validate(u, ctx);
      } catch (e) {
        unitErrs = [`validation failed: ${e.message}`];
      }
    }
    if (rowErrs.length || unitErrs.length) {
      for (const { r, msg } of rowErrs) fail([r], u.key, msg);
      // A unit is all-or-nothing: every row of an invalid unit is reported and none is loaded.
      for (const msg of unitErrs) {
        const m = /^line (\d+): (.*)$/.exec(msg);
        const target = m ? u.records.filter((r) => r.line === Number(m[1])) : u.records;
        fail(target.length ? target : u.records, u.key, m ? m[2] : msg);
      }
      const bad = new Set(errors.filter((e) => e.key === u.key).map((e) => e.line));
      for (const r of u.records)
        if (!bad.has(r.line)) fail([r], u.key, 'not loaded: another row of the same unit has an error');
      continue;
    }
    valid.push(u);
  }
  summary.errorRows = new Set(errors.map((e) => e.line)).size;

  // 3. Plan: what is already in the system (idempotency on the natural key).
  const plan = [];
  for (const u of valid) {
    const state = await loader.status(u, ctx);
    if (state === 'loaded') summary.alreadyLoaded++;
    else plan.push({ u, state });
    loader.register?.(u, ctx);
  }
  summary.toLoad = plan.length;

  const blocked = opts.strict && errors.length;
  if (blocked)
    log({ event: 'blocked', reason: 'strict mode and the file has errors', errors: errors.length });

  // 4. Load.
  if (ctx.apply && !blocked && loader.loadBatch) {
    // Loaders that post one document for many rows (a price change, an opening-stock adjustment per location).
    const results = await loader.loadBatch(plan, ctx);
    for (const { u, state } of plan) {
      const res = results.get(u.key) ?? { error: 'not processed' };
      if (res.error) {
        summary.failed++;
        fail(u.records, u.key, `load failed: ${res.error}`);
        log({ event: 'failed', key: u.key, error: res.error });
      } else {
        summary.loaded++;
        if (res.approval === 'pending') summary.pendingApproval++;
        log({ event: state === 'new' ? 'loaded' : 'completed', key: u.key, rows: u.records.length, ...res });
      }
    }
  } else if (ctx.apply && !blocked) {
    for (const { u, state } of plan) {
      try {
        const res = await loader.load(u, ctx, state);
        summary.loaded++;
        if (res?.approval === 'pending') summary.pendingApproval++;
        log({ event: state === 'new' ? 'loaded' : 'completed', key: u.key, rows: u.records.length, ...res });
      } catch (e) {
        summary.failed++;
        fail(u.records, u.key, `load failed: ${e.message}`);
        log({ event: 'failed', key: u.key, error: e.message });
      }
    }
  } else {
    for (const { u, state } of plan) log({ event: 'would_load', key: u.key, state, rows: u.records.length });
  }
  writeErrors(loader, opts.out, errors);
  summary.errorRows = new Set(errors.map((e) => e.line)).size;
  return summary;
}

function writeErrors(loader, out, errors) {
  const cols = ['line', 'key', 'error', ...loader.headers];
  writeCsv(
    join(out, `${loader.entity}.errors.csv`),
    cols,
    errors
      .sort((a, b) => a.line - b.line)
      .map((e) => ({ line: e.line, key: e.key, error: e.error, ...redact(loader, e.data) })),
  );
}
