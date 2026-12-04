import { AsyncLocalStorage } from 'node:async_hooks';
import { Inject, Injectable } from '@nestjs/common';
import pg from 'pg';
import { PG_POOL } from './database.js';

type Row = Record<string, unknown>;

/**
 * Database access for every module. `tx()` opens a transaction bound to the async call chain, so services
 * called inside it (audit, outbox, numbering, other modules' public services) join the same transaction
 * (spec §5.22 transaction boundaries). Nested `tx()` calls reuse the outer transaction.
 */
@Injectable()
export class Db {
  private readonly als = new AsyncLocalStorage<pg.PoolClient>();

  constructor(@Inject(PG_POOL) readonly pool: pg.Pool) {}

  get inTransaction(): boolean {
    return this.als.getStore() !== undefined;
  }

  async query<T extends object = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    const client = this.als.getStore();
    const res = client ? await client.query(sql, params) : await this.pool.query(sql, params);
    return res.rows as T[];
  }

  async one<T extends object = Row>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const rows = await this.query<T>(sql, params);
    return rows[0];
  }

  async tx<T>(fn: () => Promise<T>): Promise<T> {
    if (this.als.getStore()) return fn();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await this.als.run(client, fn);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  /** Run outside any surrounding transaction (e.g. audit of a denied action that will roll back). */
  async detached<T>(fn: () => Promise<T>): Promise<T> {
    return this.als.exit(fn);
  }
}
