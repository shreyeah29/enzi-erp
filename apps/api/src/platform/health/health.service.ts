import { Inject, Injectable } from '@nestjs/common';
import type { HealthResponse } from '@enzi/contracts';
import type pg from 'pg';
import { ENV, type Env } from '../config/env.js';
import { PG_POOL } from '../db/database.js';

@Injectable()
export class HealthService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async check(): Promise<HealthResponse> {
    const started = performance.now();
    let database: HealthResponse['checks']['database'];
    try {
      const r = await this.pool.query<{ version: string | null }>(
        `SELECT (SELECT max(version) FROM public.schema_migrations) AS version`,
      );
      database = {
        status: 'up',
        latencyMs: Math.round(performance.now() - started),
        schemaVersion: r.rows[0]?.version ?? null,
      };
    } catch {
      database = { status: 'down' };
    }
    return {
      status: database.status === 'up' ? 'ok' : 'degraded',
      service: 'enzi-api',
      version: this.env.APP_VERSION,
      time: new Date().toISOString(),
      checks: { database },
    };
  }
}
