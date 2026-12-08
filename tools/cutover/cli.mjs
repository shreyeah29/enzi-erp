#!/usr/bin/env node
// ENZI ERP cut-over data loader (spec §15 "Migration / cut-over rehearsal"). See docs/operations/CUTOVER_RUNBOOK.md.
//
//   node tools/cutover/cli.mjs load <entity|all> --dir <csv folder> [--apply] [--strict] [--out <folder>]
//   node tools/cutover/cli.mjs reconcile --dir <csv folder> [--out <folder>]
//   node tools/cutover/cli.mjs entities
//
// `load` is a dry run unless --apply is given: it validates every file, reports errors and what would load, and writes
// nothing. All writes go through the HTTP API (never SQL), as the CUTOVER_LOADER account (the maker). Approvals the
// load raises are decided by the designated cut-over approver, a different person (maker-checker).
//
// Environment:
//   CUTOVER_API_URL            e.g. https://erp.example.com/api/v1 (default http://localhost:3000/api/v1)
//   CUTOVER_MAKER_TOKEN        bearer token of the loader account, or
//   CUTOVER_MAKER_EMAIL / CUTOVER_MAKER_PASSWORD [/ CUTOVER_MAKER_TOTP]
//   CUTOVER_APPROVER_TOKEN     bearer token of the designated approver, or
//   CUTOVER_APPROVER_EMAIL / CUTOVER_APPROVER_PASSWORD [/ CUTOVER_APPROVER_TOTP]
//   Without an approver, approvals stay pending in the approvers' inboxes and the run reports them.
//
// Exit codes: 0 = clean, 1 = row errors or reconciliation differences, 2 = usage or set-up error.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Api } from './lib/api.mjs';
import { Context } from './lib/context.mjs';
import { writeCsv } from './lib/csv.mjs';
import { reconcile } from './lib/reconcile.mjs';
import { runLoader } from './lib/runner.mjs';
import { LOADERS, byEntity } from './loaders/index.mjs';

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply' || a === '--strict') out[a.slice(2)] = true;
    else if (a.startsWith('--')) out[a.slice(2)] = argv[++i];
    else out._.push(a);
  }
  return out;
}

function usage(msg) {
  if (msg) console.error(msg);
  console.error(
    'usage: cli.mjs load <entity|all> --dir <folder> [--apply] [--strict] [--out <folder>]\n' +
      '       cli.mjs reconcile --dir <folder> [--out <folder>]\n' +
      `       entities: ${LOADERS.map((l) => l.entity).join(', ')}`,
  );
  process.exit(2);
}

function client(prefix, label, baseUrl) {
  const e = process.env;
  const token = e[`${prefix}_TOKEN`];
  const email = e[`${prefix}_EMAIL`];
  if (!token && !email) return null;
  return new Api({
    baseUrl,
    token,
    email,
    password: e[`${prefix}_PASSWORD`],
    totp: e[`${prefix}_TOTP`],
    label,
  });
}

const fmt = (rows, cols) => {
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  const line = (r) => cols.map((c, i) => String(r[c] ?? '').padEnd(w[i])).join('  ');
  return [line(Object.fromEntries(cols.map((c) => [c, c]))), ...rows.map(line)].join('\n');
};

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [cmd, target] = args._;
  if (cmd === 'entities') {
    for (const l of LOADERS)
      console.log(`${l.entity.padEnd(14)} ${l.file.padEnd(20)} ${l.headers.join(',')}`);
    return 0;
  }
  if (cmd !== 'load' && cmd !== 'reconcile') usage(cmd ? `unknown command ${cmd}` : undefined);
  if (!args.dir) usage('--dir is required');
  const dir = resolve(args.dir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const out = resolve(args.out ?? join('cutover-runs', `${stamp}-${cmd}`));
  mkdirSync(out, { recursive: true });
  const logFile = join(out, 'load-log.jsonl');
  const log = (e) => appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), ...e })}\n`);

  const baseUrl = process.env.CUTOVER_API_URL ?? 'http://localhost:3000/api/v1';
  const maker = client('CUTOVER_MAKER', 'maker', baseUrl);
  if (!maker) usage('set CUTOVER_MAKER_TOKEN or CUTOVER_MAKER_EMAIL / CUTOVER_MAKER_PASSWORD');
  const approver = client('CUTOVER_APPROVER', 'approver', baseUrl);
  const me = await maker.whoami();
  if (approver) {
    const ap = await approver.whoami();
    if (ap.id === me.id) {
      console.error('The approver must be a different person from the loader account (maker-checker).');
      return 2;
    }
  }
  const apply = cmd === 'load' && !!args.apply;
  const ctx = new Context({ maker, approver: apply ? approver : null, apply, log });
  log({
    event: 'start',
    command: cmd,
    target,
    dir,
    apply,
    maker: me.email,
    approver: approver ? (await approver.whoami()).email : null,
  });

  if (cmd === 'reconcile') {
    const lines = await reconcile(ctx, dir);
    writeCsv(
      join(out, 'reconciliation.csv'),
      ['entity', 'scope', 'measure', 'source', 'system', 'status'],
      lines,
    );
    console.log(fmt(lines, ['entity', 'scope', 'measure', 'source', 'system', 'status']));
    const bad = lines.filter((l) => l.status !== 'MATCH').length;
    console.log(
      `\n${bad ? `${bad} difference(s)` : 'All checks match'}. Report: ${join(out, 'reconciliation.csv')}`,
    );
    log({ event: 'reconciled', checks: lines.length, differences: bad });
    return bad ? 1 : 0;
  }

  if (!target) usage('load needs an entity or "all"');
  const loaders = target === 'all' ? LOADERS : [byEntity(target)];
  if (!loaders[0]) usage(`unknown entity ${target}`);
  const summaries = [];
  for (const l of loaders) {
    const s = await runLoader(l, ctx, { dir, out, strict: !!args.strict });
    summaries.push(s);
    log({ event: 'summary', ...s });
  }
  writeFileSync(join(out, 'summary.json'), `${JSON.stringify(summaries, null, 2)}\n`);
  console.log(
    fmt(summaries, [
      'entity',
      'mode',
      'rows',
      'units',
      'errorRows',
      'alreadyLoaded',
      'toLoad',
      'loaded',
      'failed',
      'pendingApproval',
      'skipped',
    ]),
  );
  console.log(`\n${apply ? 'Applied' : 'Dry run (nothing written; add --apply to load)'}. Reports: ${out}`);
  return summaries.some((s) => s.errorRows || s.failed || s.fatal) ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`cut-over: ${e.message}`);
    process.exit(2);
  },
);
