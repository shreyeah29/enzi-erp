import { Inject, Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Db } from '../db/db.js';
import { insertRow, toApi, toApiAll, updateRow } from '../db/sql.js';
import { AppError } from '../errors/app-error.js';

export type Channel = 'whatsapp' | 'email' | 'sms';

/** Provider port (WhatsApp BSP, email, SMS OTP; spec §9). Adapters are chosen per OD-22..25. */
export interface MessageProvider {
  send(m: {
    channel: Channel;
    recipient: string;
    subject?: string | null;
    body: string;
    providerTemplateId?: string | null;
  }): Promise<{ providerMessageId: string }>;
}
export const MESSAGE_PROVIDER = Symbol('MESSAGE_PROVIDER');

/** Development adapter: records the message as sent and logs it. Never contacts a real provider. */
export class LogMessageProvider implements MessageProvider {
  private readonly log = new Logger('Messages');
  readonly sent: { channel: Channel; recipient: string; body: string }[] = [];
  async send(m: { channel: Channel; recipient: string; body: string }) {
    this.sent.push(m);
    this.log.debug(`[${m.channel}] -> ${m.recipient.replace(/.(?=.{4})/g, '*')}: ${m.body.slice(0, 80)}`);
    return { providerMessageId: `log-${Date.now()}-${this.sent.length}` };
  }
}

/** Consent check registered by CRM (spec §4.14, AC-42). Returns true when marketing on this channel is allowed. */
export type ConsentChecker = (customerId: string, channel: Channel) => Promise<boolean>;

export const TemplateIn = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{1,59}$/),
  channel: z.enum(['whatsapp', 'email', 'sms']),
  locale: z.string().default('en-IN'),
  eventCode: z.string().max(60).optional(),
  providerTemplateId: z.string().max(100).optional(),
  subject: z.string().max(200).optional(),
  body: z.string().min(1).max(5000),
  variables: z.array(z.string()).default([]),
  category: z.enum(['transactional', 'marketing', 'otp']),
});

export interface SendRequest {
  templateCode: string;
  channel: Channel;
  recipient: string;
  variables?: Record<string, string | number>;
  customerId?: string | null;
  userId?: string | null;
  relatedType?: string;
  relatedId?: string;
  locale?: string;
  /**
   * E-mail address for the WhatsApp → e-mail fallback of transactional messages (spec §9.2 I4): used when the
   * WhatsApp send fails, or the provider reports it failed.
   */
  fallbackEmail?: string | null;
}

/** Template-based outbound messages (spec §4.1 msg). Queued in the caller's transaction, sent by a job. */
@Injectable()
export class MessagingService {
  private consent: ConsentChecker | undefined;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(MESSAGE_PROVIDER) private readonly provider: MessageProvider,
  ) {}

  registerConsentChecker(fn: ConsentChecker) {
    this.consent = fn;
  }

  listTemplates() {
    return this.db.query(`SELECT * FROM msg.template ORDER BY code, channel`).then(toApiAll);
  }

  async createTemplate(v: z.infer<typeof TemplateIn>) {
    return this.db.tx(async () => {
      // `variables` is a jsonb column: a string array would otherwise be sent as text[] by insertRow.
      const row = await insertRow(this.db, 'msg.template', {
        ...v,
        variables: JSON.stringify(v.variables ?? []),
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'msg.template',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  async approveTemplate(id: string) {
    return this.db.tx(async () => {
      const row = await updateRow(this.db, 'msg.template', id, { status: 'approved' });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'msg.template',
        subjectId: id,
        after: { status: 'approved' },
      });
      return toApi(row);
    });
  }

  /**
   * Queue a message. Marketing messages are suppressed unless the customer consented on that channel.
   * Missing templates are not an error for transactional sends: they are recorded as `failed` so operations can see them.
   */
  async send(r: SendRequest): Promise<{ id: string; status: string }> {
    const t = await this.db.one<{
      id: string;
      subject: string | null;
      body: string;
      category: string;
      status: string;
    }>(
      `SELECT id, subject, body, category, status FROM msg.template WHERE code = $1 AND channel = $2 AND locale = $3`,
      [r.templateCode, r.channel, r.locale ?? 'en-IN'],
    );
    let status = 'queued';
    let error: string | null = null;
    if (!t) {
      status = 'failed';
      error = `template ${r.templateCode}/${r.channel} missing`;
    } else if (t.status !== 'approved') {
      status = 'failed';
      error = `template ${r.templateCode}/${r.channel} not approved`;
    } else if (t.category === 'marketing') {
      const ok = r.customerId && this.consent ? await this.consent(r.customerId, r.channel) : false;
      if (!ok) status = 'suppressed_no_consent';
    }
    const vars = r.variables ?? {};
    const render = (s: string | null) =>
      s ? s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => String(vars[k] ?? '')) : null;
    const row = await insertRow(this.db, 'msg.message', {
      templateId: t?.id ?? null,
      channel: r.channel,
      recipient: r.recipient,
      customerId: r.customerId ?? null,
      userId: r.userId ?? null,
      payload: vars,
      renderedSubject: render(t?.subject ?? null),
      renderedBody: render(t?.body ?? null),
      relatedType: r.relatedType ?? null,
      relatedId: r.relatedId ?? null,
      status,
      error,
      fallbackRecipient: r.channel === 'whatsapp' ? (r.fallbackEmail ?? null) : null,
    });
    return { id: row.id as string, status };
  }

  /**
   * WhatsApp failed for a transactional message: queue the same template on e-mail to the fallback address, once.
   * Returns the e-mail message id, or null when there is no fallback (marketing, no address, already done).
   */
  private async fallBackToEmail(messageId: string): Promise<string | null> {
    const m = await this.db.one<{
      channel: string;
      fallback_recipient: string | null;
      fallback_message_id: string | null;
      payload: Record<string, string | number>;
      customer_id: string | null;
      user_id: string | null;
      related_type: string | null;
      related_id: string | null;
      code: string | null;
      locale: string | null;
      category: string | null;
    }>(
      `SELECT m.channel, m.fallback_recipient, m.fallback_message_id, m.payload, m.customer_id, m.user_id, m.related_type,
              m.related_id, t.code, t.locale, t.category
       FROM msg.message m LEFT JOIN msg.template t ON t.id = m.template_id WHERE m.id = $1 FOR UPDATE OF m`,
      [messageId],
    );
    if (
      !m ||
      m.channel !== 'whatsapp' ||
      m.category !== 'transactional' ||
      !m.fallback_recipient ||
      m.fallback_message_id ||
      !m.code
    )
      return null;
    const email = await this.send({
      templateCode: m.code,
      channel: 'email',
      recipient: m.fallback_recipient,
      variables: m.payload,
      customerId: m.customer_id,
      userId: m.user_id,
      relatedType: m.related_type ?? undefined,
      relatedId: m.related_id ?? undefined,
      locale: m.locale ?? undefined,
    });
    await this.db.query(`UPDATE msg.message SET fallback_message_id = $2, updated_at = now() WHERE id = $1`, [
      messageId,
      email.id,
    ]);
    return email.id;
  }

  /** Job: send queued messages through the provider (optionally only the given messages). */
  async dispatchQueued(limit = 100, onlyIds?: string[]): Promise<number> {
    const rows = await this.db.query<{
      id: string;
      channel: Channel;
      recipient: string;
      rendered_subject: string | null;
      rendered_body: string;
      attempts: number;
    }>(
      `SELECT id, channel, recipient, rendered_subject, rendered_body, attempts FROM msg.message
       WHERE status = 'queued' AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[])) ORDER BY created_at LIMIT $1`,
      [limit, onlyIds ?? null],
    );
    let sent = 0;
    for (const m of rows) {
      try {
        const res = await this.provider.send({
          channel: m.channel,
          recipient: m.recipient,
          subject: m.rendered_subject,
          body: m.rendered_body,
        });
        await this.db.query(
          `UPDATE msg.message SET status = 'sent', provider_message_id = $2, attempts = attempts + 1, updated_at = now() WHERE id = $1`,
          [m.id, res.providerMessageId],
        );
        sent++;
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        // A transactional WhatsApp message with an e-mail fallback is not retried on WhatsApp: it goes out by e-mail.
        const fellBack = await this.db.tx(async () => {
          const id = await this.fallBackToEmail(m.id);
          if (id)
            await this.db.query(
              `UPDATE msg.message SET attempts = attempts + 1, error = $2, status = 'failed', updated_at = now() WHERE id = $1`,
              [m.id, error],
            );
          return !!id;
        });
        if (!fellBack)
          await this.db.query(
            `UPDATE msg.message SET attempts = attempts + 1, error = $2, status = CASE WHEN attempts + 1 >= 5 THEN 'failed' ELSE status END, updated_at = now() WHERE id = $1`,
            [m.id, error],
          );
      }
    }
    return sent;
  }

  /**
   * Delivery status callback from the provider (webhook). A failed transactional WhatsApp message falls back to
   * e-mail (spec §9.2 I4). Returns the fallback e-mail message id when one was queued.
   */
  async updateStatus(
    providerMessageId: string,
    status: 'delivered' | 'read' | 'failed',
    error?: string,
  ): Promise<{ id: string; fallbackMessageId: string | null }> {
    return this.db.tx(async () => {
      const r = await this.db.one<{ id: string }>(
        `UPDATE msg.message SET status = $2, error = $3, updated_at = now() WHERE provider_message_id = $1 RETURNING id`,
        [providerMessageId, status, error ?? null],
      );
      if (!r) throw AppError.notFound('Message', providerMessageId);
      const fallbackMessageId = status === 'failed' ? await this.fallBackToEmail(r.id) : null;
      return { id: r.id, fallbackMessageId };
    });
  }

  list(q: { relatedType?: string; relatedId?: string; status?: string }) {
    return this.db
      .query(
        `SELECT id, channel, regexp_replace(recipient, '.(?=.{4})', '*', 'g') AS recipient, status, related_type, related_id, error, created_at
         FROM msg.message WHERE ($1::text IS NULL OR related_type = $1) AND ($2::uuid IS NULL OR related_id = $2) AND ($3::text IS NULL OR status = $3)
         ORDER BY created_at DESC LIMIT 500`,
        [q.relatedType ?? null, q.relatedId ?? null, q.status ?? null],
      )
      .then(toApiAll);
  }
}
