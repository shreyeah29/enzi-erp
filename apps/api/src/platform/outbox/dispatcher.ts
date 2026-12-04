import { Inject, Injectable, Logger } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';
import { EventBus, type OutboxEvent } from './event-bus.js';

const MAX_ATTEMPTS = 10;

/** Fans outbox events out to subscribers and runs deliveries with retry and dead-lettering (spec §7.6). */
@Injectable()
export class OutboxDispatcher {
  private readonly log = new Logger('Outbox');

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(EventBus) private readonly bus: EventBus,
  ) {}

  /** Step 1: create one delivery per subscriber for each unpublished event. Returns events fanned out. */
  async fanOut(batch = 200): Promise<number> {
    return this.db.tx(async () => {
      const events = await this.db.query<{ id: string; event_type: string }>(
        `SELECT id, event_type FROM intg.outbox_event WHERE published_at IS NULL
         ORDER BY occurred_at, id LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [batch],
      );
      for (const e of events) {
        for (const s of this.bus.subscribersOf(e.event_type)) {
          await this.db.query(
            `INSERT INTO intg.event_delivery (id, event_id, subscriber) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
            [uuidv7(), e.id, s],
          );
        }
        await this.db.query(`UPDATE intg.outbox_event SET published_at = now() WHERE id = $1`, [e.id]);
      }
      return events.length;
    });
  }

  /** Step 2: run due deliveries. Each runs in its own transaction; failures back off exponentially. */
  async deliver(batch = 50): Promise<number> {
    const due = await this.db.query<{ id: string }>(
      `SELECT id FROM intg.event_delivery WHERE status = 'pending' AND next_attempt_at <= now()
       ORDER BY next_attempt_at LIMIT $1`,
      [batch],
    );
    let done = 0;
    for (const d of due) {
      const ok = await this.deliverOne(d.id);
      if (ok) done++;
    }
    return done;
  }

  private async deliverOne(deliveryId: string): Promise<boolean> {
    try {
      return await this.db.tx(async () => {
        const row = await this.db.one<{
          subscriber: string;
          event_id: string;
          event_type: string;
          aggregate_type: string;
          aggregate_id: string;
          payload: Record<string, unknown>;
          occurred_at: Date;
        }>(
          `SELECT d.subscriber, d.event_id, e.event_type, e.aggregate_type, e.aggregate_id, e.payload, e.occurred_at
           FROM intg.event_delivery d JOIN intg.outbox_event e ON e.id = d.event_id
           WHERE d.id = $1 AND d.status = 'pending' FOR UPDATE OF d SKIP LOCKED`,
          [deliveryId],
        );
        if (!row) return false;
        const handler = this.bus.handler(row.event_type, row.subscriber);
        if (!handler) throw new Error(`No handler registered for ${row.subscriber}/${row.event_type}`);
        const event: OutboxEvent = {
          id: row.event_id,
          eventType: row.event_type,
          aggregateType: row.aggregate_type,
          aggregateId: row.aggregate_id,
          payload: row.payload,
          occurredAt: row.occurred_at.toISOString(),
        };
        await RequestContext.asSystem(() => handler(event), `event-${row.event_id}`);
        await this.db.query(
          `UPDATE intg.event_delivery SET status = 'done', processed_at = now(), attempts = attempts + 1 WHERE id = $1`,
          [deliveryId],
        );
        return true;
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.warn(`delivery ${deliveryId} failed: ${msg}`);
      await this.db.query(
        `UPDATE intg.event_delivery SET attempts = attempts + 1, last_error = $2,
           status = CASE WHEN attempts + 1 >= $3 THEN 'dead' ELSE 'pending' END,
           next_attempt_at = now() + (interval '1 second' * power(2, least(attempts + 1, 12)))
         WHERE id = $1`,
        [deliveryId, msg.slice(0, 2000), MAX_ATTEMPTS],
      );
      return false;
    }
  }

  /** Fan out and deliver until nothing is left that is due now. Used by the worker loop and by tests. */
  async drain(maxRounds = 20): Promise<void> {
    for (let i = 0; i < maxRounds; i++) {
      const fanned = await this.fanOut();
      const delivered = await this.deliver();
      if (fanned === 0 && delivered === 0) return;
    }
  }

  async replay(deliveryId: string): Promise<void> {
    await this.db.query(
      `UPDATE intg.event_delivery SET status = 'pending', next_attempt_at = now(), attempts = 0 WHERE id = $1 AND status = 'dead'`,
      [deliveryId],
    );
  }
}
