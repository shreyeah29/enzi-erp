import pg from 'pg';

export const PG_POOL = Symbol('PG_POOL');

// Keep DATE columns as 'YYYY-MM-DD' strings (business dates, spec §5.1) instead of JS Dates in local time.
pg.types.setTypeParser(1082, (v) => v);

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 30_000,
  });
}
