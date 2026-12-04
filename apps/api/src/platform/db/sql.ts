import { uuidv7 } from '@enzi/domain-kernel';
import { RequestContext } from '../context/request-context.js';
import { AppError } from '../errors/app-error.js';
import type { Db } from './db.js';

export const snake = (s: string): string => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
export const camel = (s: string): string => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** snake_case DB row -> camelCase API object (Dates -> ISO strings). */
export function toApi<T = Record<string, unknown>>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[camel(k)] = v instanceof Date ? v.toISOString() : v;
  return out as T;
}
export const toApiAll = <T = Record<string, unknown>>(rows: Record<string, unknown>[]): T[] =>
  rows.map((r) => toApi<T>(r));

const IDENT = /^[a-z_][a-z0-9_]*(\.[a-z_"][a-z0-9_"]*)?$/;
function ident(s: string): string {
  if (!IDENT.test(s)) throw new Error(`Bad identifier ${s}`);
  return s;
}

/**
 * INSERT a row into a table that has the standard columns (spec §5.1). Keys may be camelCase; undefined values are
 * skipped. Returns the inserted row (snake_case).
 */
export async function insertRow<T extends object = Record<string, unknown>>(
  db: Db,
  table: string,
  values: Record<string, unknown>,
  opts: { standard?: boolean } = {},
): Promise<T> {
  const standard = opts.standard ?? true;
  const row: Record<string, unknown> = { id: uuidv7() };
  for (const [k, v] of Object.entries(values)) if (v !== undefined) row[snake(k)] = v;
  if (standard) {
    const uid = RequestContext.userId();
    row.created_by = uid;
    row.updated_by = uid;
  }
  const cols = Object.keys(row).map(ident);
  const params = Object.values(row).map(jsonify);
  const sql = `INSERT INTO ${ident(table)} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`;
  const out = await db.query<T>(sql, params);
  return out[0]!;
}

/**
 * Optimistic-locking UPDATE (spec §7.5 If-Match). `expectedVersion` undefined skips the check (internal updates).
 * Throws 404 when the row is missing and 409 STALE_ROW_VERSION when another update came first.
 */
export async function updateRow<T extends object = Record<string, unknown>>(
  db: Db,
  table: string,
  id: string,
  patch: Record<string, unknown>,
  expectedVersion?: number,
): Promise<T> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    params.push(jsonify(v));
    sets.push(`${ident(snake(k))} = $${params.length}`);
  }
  params.push(RequestContext.userId());
  sets.push(`updated_at = now()`, `updated_by = $${params.length}`, `row_version = row_version + 1`);
  let where = 'id = $1';
  if (expectedVersion !== undefined) {
    params.push(expectedVersion);
    where += ` AND row_version = $${params.length}`;
  }
  const rows = await db.query<T>(
    `UPDATE ${ident(table)} SET ${sets.join(', ')} WHERE ${where} RETURNING *`,
    params,
  );
  if (rows[0]) return rows[0];
  const exists = await db.one(`SELECT row_version FROM ${ident(table)} WHERE id = $1`, [id]);
  if (!exists) throw AppError.notFound(table, id);
  throw AppError.conflict(
    'STALE_ROW_VERSION',
    'The record was changed by someone else. Reload and try again.',
    {
      currentVersion: exists.row_version,
    },
  );
}

/** SELECT ... FOR UPDATE by id, 404 when missing. */
export async function lockRow<T extends object = Record<string, unknown>>(
  db: Db,
  table: string,
  id: string,
  what = table,
): Promise<T> {
  const row = await db.one<T>(`SELECT * FROM ${ident(table)} WHERE id = $1 FOR UPDATE`, [id]);
  if (!row) throw AppError.notFound(what, id);
  return row;
}

export async function getRow<T extends object = Record<string, unknown>>(
  db: Db,
  table: string,
  id: string,
  what = table,
): Promise<T> {
  const row = await db.one<T>(`SELECT * FROM ${ident(table)} WHERE id = $1`, [id]);
  if (!row) throw AppError.notFound(what, id);
  return row;
}

function jsonify(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v; // text[] / uuid[]
  if (typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v)) return JSON.stringify(v);
  return v;
}

/** Parse an If-Match header into a row version (accepts `3`, `"3"` and `W/"3"`). */
export function ifMatch(header: string | undefined): number | undefined {
  if (!header) return undefined;
  const m = /(\d+)/.exec(header);
  return m ? Number(m[1]) : undefined;
}
