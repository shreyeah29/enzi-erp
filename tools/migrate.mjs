#!/usr/bin/env node
// Forward-only SQL migration runner (spec §7.4, §14.3 M0).
// Files: db/migrations/NNNN_description.sql, applied in order, each in its own transaction.
// An applied file must never change: its SHA-256 is recorded and verified on every run.
// Usage: node tools/migrate.mjs up|status   (DATABASE_URL from env or .env)
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.DATABASE_URL && existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(2);
}
const dir = join(root, 'db', 'migrations');
const NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;
const LOCK_KEY = 7_720_260_001; // pg_advisory_lock key: one runner at a time

const files = readdirSync(dir)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((f) => {
    const m = NAME.exec(f);
    if (!m) throw new Error(`Bad migration file name: ${f} (expected NNNN_snake_case.sql)`);
    const sql = readFileSync(join(dir, f), 'utf8');
    return { version: m[1], name: f, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  });
const dup = files.find((f, i) => i > 0 && files[i - 1].version === f.version);
if (dup) throw new Error(`Duplicate migration version ${dup.version}`);

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
  await client.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (
    version text PRIMARY KEY, name text NOT NULL, checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(), applied_by text NOT NULL DEFAULT current_user)`);
  const applied = new Map(
    (await client.query('SELECT version, name, checksum FROM public.schema_migrations')).rows.map((r) => [
      r.version,
      r,
    ]),
  );
  for (const [v, r] of applied) {
    const f = files.find((x) => x.version === v);
    if (!f) throw new Error(`Applied migration ${r.name} is missing from db/migrations`);
    if (f.checksum !== r.checksum) throw new Error(`Applied migration ${r.name} was modified after it ran`);
  }
  const pending = files.filter((f) => !applied.has(f.version));
  const cmd = process.argv[2] ?? 'status';
  if (cmd === 'status') {
    for (const f of files) console.log(`${applied.has(f.version) ? 'applied' : 'PENDING'}  ${f.name}`);
    console.log(`${applied.size} applied, ${pending.length} pending`);
  } else if (cmd === 'up') {
    for (const f of pending) {
      await client.query('BEGIN');
      try {
        await client.query(f.sql);
        await client.query(
          'INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [f.version, f.name, f.checksum],
        );
        await client.query('COMMIT');
        console.log(`applied  ${f.name}`);
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`${f.name} failed: ${e.message}`);
      }
    }
    console.log(pending.length ? `${pending.length} migration(s) applied` : 'database is up to date');
  } else {
    console.error(`Unknown command "${cmd}" (use up | status)`);
    process.exitCode = 2;
  }
} finally {
  await client.end();
}
