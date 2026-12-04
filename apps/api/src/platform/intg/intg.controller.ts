import { Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { Db } from '../db/db.js';
import { toApiAll } from '../db/sql.js';
import { RequirePermission } from '../iam/permissions.decorator.js';
import { Scheduler } from '../jobs/scheduler.js';
import { OutboxDispatcher } from '../outbox/dispatcher.js';

/** IT admin console: dead letters with replay, jobs and their runs (spec §7.6 step 5, §7.9). */
@Controller('admin/integration')
export class IntegrationController {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(OutboxDispatcher) private readonly dispatcher: OutboxDispatcher,
    @Inject(Scheduler) private readonly scheduler: Scheduler,
  ) {}

  @Get('dead-letters')
  @RequirePermission('intg.admin')
  async deadLetters() {
    return toApiAll(
      await this.db.query(
        `SELECT d.id, d.subscriber, d.attempts, d.last_error, e.event_type, e.aggregate_type, e.aggregate_id, e.occurred_at
         FROM intg.event_delivery d JOIN intg.outbox_event e ON e.id = d.event_id WHERE d.status = 'dead' ORDER BY e.occurred_at DESC LIMIT 500`,
      ),
    );
  }

  @Post('dead-letters/:id/replay')
  @HttpCode(200)
  @RequirePermission('intg.admin')
  async replay(@Param('id', ParseUUIDPipe) id: string) {
    await this.dispatcher.replay(id);
    return { id, status: 'pending' };
  }

  @Get('jobs')
  @RequirePermission('intg.admin')
  async jobs() {
    const runs = await this.db.query<{ job_code: string }>(
      `SELECT DISTINCT ON (job_code) job_code, started_at, finished_at, status, detail FROM intg.job_run ORDER BY job_code, started_at DESC`,
    );
    const last = new Map(runs.map((r) => [r.job_code, r]));
    return this.scheduler.list().map((code) => ({ code, lastRun: last.get(code) ?? null }));
  }

  @Post('jobs/:code/run')
  @HttpCode(200)
  @RequirePermission('intg.admin')
  run(@Param('code') code: string) {
    return this.scheduler.runNow(code);
  }
}
