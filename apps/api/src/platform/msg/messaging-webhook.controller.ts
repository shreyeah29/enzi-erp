import { Body, Controller, Headers, HttpCode, Inject, Post, Req } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { z } from 'zod';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';
import { AppError } from '../errors/app-error.js';
import { parse } from '../http/validation.js';
import type { RawBodyReq } from '../http/webhook-signature.js';
import { Public } from '../iam/permissions.decorator.js';
import { MessagingService } from './messaging.service.js';
import { WebhookSigner } from './providers.js';

const StatusIn = z.object({
  eventId: z.string().min(1).max(120),
  providerMessageId: z.string().min(1).max(120),
  status: z.enum(['delivered', 'read', 'failed']),
  error: z.string().max(500).optional(),
});

/**
 * Delivery-status webhooks of the messaging providers (spec §8.2 `/api/v1/webhooks/{whatsapp, email}`, §9.2 I4-I6):
 * signature-verified, logged in intg.inbound_webhook and idempotent per provider event id.
 */
@Controller('webhooks')
export class MessagingWebhookController {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(MessagingService) private readonly msg: MessagingService,
    @Inject(WebhookSigner) private readonly signer: WebhookSigner,
  ) {}

  @Public() @Post('whatsapp') @HttpCode(200) whatsapp(
    @Body() b: unknown,
    @Req() req: RawBodyReq,
    @Headers('x-enzi-signature') sig?: string,
  ) {
    return this.status('whatsapp', b, req, sig);
  }
  @Public() @Post('email') @HttpCode(200) email(
    @Body() b: unknown,
    @Req() req: RawBodyReq,
    @Headers('x-enzi-signature') sig?: string,
  ) {
    return this.status('email', b, req, sig);
  }
  @Public() @Post('sms') @HttpCode(200) sms(
    @Body() b: unknown,
    @Req() req: RawBodyReq,
    @Headers('x-enzi-signature') sig?: string,
  ) {
    return this.status('sms', b, req, sig);
  }

  private async status(channel: string, body: unknown, req: RawBodyReq, signature: string | undefined) {
    const provider = `msg-${channel}`;
    if (!this.signer.verify(body, signature, req)) {
      await this.db.query(
        `INSERT INTO intg.inbound_webhook (id, provider, event_id, signature_valid, payload, result) VALUES ($1,$2,$3,false,$4,'rejected')`,
        [uuidv7(), provider, `invalid-${uuidv7()}`, JSON.stringify(body ?? null)],
      );
      throw AppError.unauthorized('Webhook signature is invalid', 'WEBHOOK_SIGNATURE_INVALID');
    }
    const v = parse(StatusIn, body);
    return RequestContext.asSystem(
      () =>
        this.db.tx(async () => {
          await this.db.query(
            `INSERT INTO intg.inbound_webhook (id, provider, event_id, signature_valid, payload) VALUES ($1,$2,$3,true,$4)
             ON CONFLICT (provider, event_id) DO NOTHING`,
            [uuidv7(), provider, v.eventId, JSON.stringify(body)],
          );
          const row = await this.db.one<{ id: string; processed_at: Date | null }>(
            `SELECT id, processed_at FROM intg.inbound_webhook WHERE provider = $1 AND event_id = $2 FOR UPDATE`,
            [provider, v.eventId],
          );
          if (row!.processed_at) return { duplicate: true };
          const r = await this.msg.updateStatus(v.providerMessageId, v.status, v.error);
          await this.db.query(
            `UPDATE intg.inbound_webhook SET processed_at = now(), result = 'ok' WHERE id = $1`,
            [row!.id],
          );
          return { duplicate: false, messageId: r.id, fallbackMessageId: r.fallbackMessageId };
        }),
      `webhook-${provider}-${v.eventId}`,
    );
  }
}
