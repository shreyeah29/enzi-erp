import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';

export interface JobDefinition {
  code: string;
  /** Run every N milliseconds, or daily at a local time in Asia/Kolkata ("HH:MM"), or weekly ("Mon 07:00"). */
  every?: number;
  dailyAt?: string;
  weeklyAt?: string;
  run: () => Promise<Record<string, unknown> | void>;
}

/**
 * Background jobs (spec §7.9). Runs only in a worker process (PROCESS_ROLE=worker|all). A Postgres advisory lock
 * per job keeps two workers from running the same job at once. Every run is logged in intg.job_run.
 */
@Injectable()
export class Scheduler implements OnApplicationShutdown {
  private readonly log = new Logger('Scheduler');
  private readonly jobs = new Map<string, JobDefinition>();
  private timer: NodeJS.Timeout | undefined;
  private readonly lastRun = new Map<string, number>();
  private running = false;

  constructor(@Inject(Db) private readonly db: Db) {}

  register(job: JobDefinition): void {
    if (this.jobs.has(job.code)) throw new Error(`Duplicate job ${job.code}`);
    this.jobs.set(job.code, job);
  }

  list(): string[] {
    return [...this.jobs.keys()];
  }

  start(tickMs = 1_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), tickMs);
    this.log.log(`worker started with ${this.jobs.size} jobs`);
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = Date.now();
      for (const job of this.jobs.values()) {
        if (this.isDue(job, now)) {
          this.lastRun.set(job.code, now);
          await this.runNow(job.code).catch((e) =>
            this.log.error(`${job.code}: ${e instanceof Error ? e.message : e}`),
          );
        }
      }
    } finally {
      this.running = false;
    }
  }

  private isDue(job: JobDefinition, now: number): boolean {
    const last = this.lastRun.get(job.code) ?? 0;
    if (job.every) return now - last >= job.every;
    const ist = new Date(now + 5.5 * 3600_000); // IST has no DST
    const hhmm = `${String(ist.getUTCHours()).padStart(2, '0')}:${String(ist.getUTCMinutes()).padStart(2, '0')}`;
    if (job.dailyAt) return hhmm === job.dailyAt && now - last > 60_000;
    if (job.weeklyAt) {
      const [day, time] = job.weeklyAt.split(' ');
      const dayName = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][ist.getUTCDay()];
      return dayName === day && hhmm === time && now - last > 60_000;
    }
    return false;
  }

  /** Run a job immediately (admin console, tests). Returns the run's detail. */
  async runNow(code: string): Promise<Record<string, unknown>> {
    const job = this.jobs.get(code);
    if (!job) throw new Error(`Unknown job ${code}`);
    const lockKey = hashCode(code);
    const client = await this.db.pool.connect();
    try {
      const got = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [lockKey]);
      if (!got.rows[0]?.ok) return { skipped: 'already running' };
      const runId = uuidv7();
      await this.db.query(`INSERT INTO intg.job_run (id, job_code) VALUES ($1,$2)`, [runId, code]);
      try {
        const detail = (await RequestContext.asSystem(() => job.run(), `job-${code}-${runId}`)) ?? {};
        await this.db.query(
          `UPDATE intg.job_run SET finished_at = now(), status = 'succeeded', detail = $2 WHERE id = $1`,
          [runId, JSON.stringify(detail)],
        );
        return detail;
      } catch (e) {
        await this.db.query(
          `UPDATE intg.job_run SET finished_at = now(), status = 'failed', detail = $2 WHERE id = $1`,
          [runId, JSON.stringify({ error: e instanceof Error ? e.message : String(e) })],
        );
        throw e;
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [lockKey]).catch(() => undefined);
      client.release();
    }
  }
}

function hashCode(s: string): number {
  let h = 0;
  for (const c of s) h = (Math.imul(31, h) + c.charCodeAt(0)) | 0;
  return h;
}
