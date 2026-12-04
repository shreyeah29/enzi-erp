import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import type pg from 'pg';
import { ENV, loadEnv, type Env } from './config/env.js';
import { createPool, PG_POOL } from './db/database.js';
import { Db } from './db/db.js';

/** Process-wide singletons: validated env, the Postgres pool and the Db helper. */
@Global()
@Module({
  providers: [
    { provide: ENV, useFactory: () => loadEnv() },
    {
      provide: PG_POOL,
      inject: [ENV],
      useFactory: (env: Env) => createPool(env.APP_DATABASE_URL ?? env.DATABASE_URL),
    },
    Db,
  ],
  exports: [ENV, PG_POOL, Db],
})
export class CoreModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}
  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
