import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { Db } from '../db/db.js';

/** Writes domain events in the same transaction as the business change (transactional outbox, spec §7.6). */
@Injectable()
export class OutboxService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async publish(
    eventType: string,
    aggregateType: string,
    aggregateId: string,
    payload: Record<string, unknown>,
  ): Promise<string> {
    const id = uuidv7();
    await this.db.query(
      `INSERT INTO intg.outbox_event (id, event_type, aggregate_type, aggregate_id, payload, occurred_at) VALUES ($1,$2,$3,$4,$5, clock_timestamp())`,
      [id, eventType, aggregateType, aggregateId, JSON.stringify({ v: 1, ...payload })],
    );
    return id;
  }
}
