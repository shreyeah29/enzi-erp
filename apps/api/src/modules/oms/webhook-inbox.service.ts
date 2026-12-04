import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { AppError } from '../../platform/errors/app-error.js';

/**
 * Inbound webhooks (spec §7.6, §9.1 "signed webhooks → intg inbound webhook log"). Every call is logged; a bad
 * signature is logged and refused with 401; an event already processed is acknowledged without running again.
 * Processing runs as the system actor in one transaction with the log row.
 */
@Injectable()
export class WebhookInbox {
  constructor(@Inject(Db) private readonly db: Db) {}

  async receive<T>(
    provider: string,
    parsed: { eventId: string } | null,
    payload: unknown,
    process: () => Promise<T>,
  ): Promise<{ duplicate: boolean; result?: T }> {
    if (!parsed || !parsed.eventId) {
      await this.db.query(
        `INSERT INTO intg.inbound_webhook (id, provider, event_id, signature_valid, payload, result) VALUES ($1,$2,$3,false,$4,'rejected')`,
        [uuidv7(), provider, `invalid-${uuidv7()}`, JSON.stringify(payload ?? null)],
      );
      throw AppError.unauthorized('Webhook signature is invalid', 'WEBHOOK_SIGNATURE_INVALID');
    }
    return RequestContext.asSystem(
      () =>
        this.db.tx(async () => {
          await this.db.query(
            `INSERT INTO intg.inbound_webhook (id, provider, event_id, signature_valid, payload) VALUES ($1,$2,$3,true,$4)
             ON CONFLICT (provider, event_id) DO NOTHING`,
            [uuidv7(), provider, parsed.eventId, JSON.stringify(payload)],
          );
          const row = await this.db.one<{ id: string; processed_at: Date | null }>(
            `SELECT id, processed_at FROM intg.inbound_webhook WHERE provider = $1 AND event_id = $2 FOR UPDATE`,
            [provider, parsed.eventId],
          );
          if (row!.processed_at) return { duplicate: true };
          const result = await process();
          await this.db.query(
            `UPDATE intg.inbound_webhook SET processed_at = now(), result = 'ok' WHERE id = $1`,
            [row!.id],
          );
          return { duplicate: false, result };
        }),
      `webhook-${provider}-${parsed.eventId}`,
    );
  }
}
