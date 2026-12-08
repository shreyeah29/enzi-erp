import { Inject, Injectable, Logger } from '@nestjs/common';
import { Decimal, uuidv7 } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { EventBus, type OutboxEvent } from '../../platform/outbox/event-bus.js';
import { ApprovalService, type ApprovalOutcome } from '../../platform/wf/approval.service.js';
import type * as S from './fin.schemas.js';
import { LedgerService, type Dimensions, type JournalLineDraft } from './ledger.service.js';

export const POSTING_RULE_SUBJECT = 'fin.posting_rule';

/** An amount for one line role. A plain value is in the posting's currency at the posting's rate. */
export type PostingAmount =
  | Decimal
  | string
  | {
      amount: Decimal | string;
      currency?: string;
      fxRate?: Decimal | string;
      /** Fixed functional amount (e.g. AP carried at the invoice rate, or an FX difference). */
      functional?: Decimal | string;
    };

/**
 * Input to PostingService.post. Each role in `amounts` is looked up in the entity's approved posting rules for the
 * event type to find its account and side. A negative amount posts to the opposite side (FX gains and losses).
 */
export interface PostingInput {
  legalEntityId: string;
  date: string;
  currency?: string;
  fxRate?: Decimal | string;
  amounts: Record<string, PostingAmount>;
  accountOverrides?: Record<string, string>;
  dimensions?: Dimensions;
  roleDimensions?: Record<string, Dimensions>;
  sourceType?: string;
  sourceId?: string;
  sourceEventId?: string;
  /** Idempotency: a second post with the same key returns the first journal. */
  postingKey?: string;
  narration?: string;
  kind?: 'auto' | 'revaluation';
}

/**
 * Turns an outbox event into a posting input; null = nothing to post. A list posts several journals for one event, in
 * order (e.g. an online return's GST credit note and its COGS reversal); every journal after the first needs its own
 * posting key (the default for those is `event:<id>:<index>`).
 */
export type MappedPosting = PostingInput | null | (PostingInput | null)[];
export type EventMapper = (event: OutboxEvent) => MappedPosting | Promise<MappedPosting>;

interface RuleRow {
  id: string;
  line_role: string;
  side: 'debit' | 'credit';
  account_id: string;
  dimension_mapping: Record<string, string>;
}

/** Errors that mean "cannot post yet" rather than "bug": the event is parked and retried. */
const PARKABLE = new Set([
  'FIN_POSTING_RULES_MISSING',
  'FIN_POSTING_ROLE_UNMAPPED',
  'FIN_ACCOUNT_ROLE_MISSING',
  'PERIOD_CLOSED',
  'FISCAL_PERIOD_MISSING',
  'NUMBER_SERIES_MISSING',
  'FX_RATE_MISSING',
  'FIN_TAX_REGISTRATION_MISSING',
  'TAX_RULE_MISSING',
  // The journal this one releases (e.g. the online order's advance) has not posted yet.
  'FIN_SOURCE_NOT_POSTED',
]);

/**
 * Posting rules and the posting engine (spec §4.16 Ledger "posting rules (event type → debit/credit accounts with
 * dimensions)"). Rules are effective-dated per entity; changes go through TAX_CONFIG_CHANGE [OWN DQ 1.7].
 * `subscribe(eventType, mapper)` connects any outbox event to posting; events that cannot post yet are parked in
 * fin.unposted_event, retried by the `fin.unposted_retry` job and block period close.
 */
@Injectable()
export class PostingService {
  private readonly log = new Logger('FinPosting');
  private readonly mappers = new Map<string, EventMapper>();

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(LedgerService) private readonly ledger: LedgerService,
  ) {}

  // ---------- posting ----------
  async post(eventType: string, p: PostingInput): Promise<{ id: string; journalNo: string; status: string }> {
    return this.db.tx(async () => {
      if (p.postingKey) {
        const dup = await this.db.one<{ id: string; journal_no: string; status: string }>(
          `SELECT id, journal_no, status FROM fin.journal_entry WHERE legal_entity_id = $1 AND posting_key = $2`,
          [p.legalEntityId, p.postingKey],
        );
        if (dup) return { id: dup.id, journalNo: dup.journal_no, status: dup.status };
      }
      const le = await this.org.legalEntity(p.legalEntityId);
      const rules = await this.db.query<RuleRow>(
        `SELECT id, line_role, side, account_id, dimension_mapping FROM fin.posting_rule
         WHERE legal_entity_id = $1 AND event_type = $2 AND status = 'approved'
           AND valid_from <= $3 AND (valid_to IS NULL OR valid_to >= $3)`,
        [p.legalEntityId, eventType, p.date],
      );
      if (!rules.length)
        throw AppError.rule('FIN_POSTING_RULES_MISSING', `No posting rules for ${eventType} in ${le.code}`, {
          eventType,
          legalEntityId: p.legalEntityId,
        });
      const baseCurrency = p.currency ?? le.functionalCurrency;
      const rateCache = new Map<string, Decimal>();
      const rateFor = async (ccy: string): Promise<Decimal> => {
        if (ccy === baseCurrency && p.fxRate !== undefined) return Decimal.of(p.fxRate);
        let r = rateCache.get(ccy);
        if (!r) rateCache.set(ccy, (r = await this.org.fxRate(ccy, le.functionalCurrency, p.date)));
        return r;
      };
      const lines: JournalLineDraft[] = [];
      for (const [role, spec] of Object.entries(p.amounts)) {
        const s = typeof spec === 'string' || spec instanceof Decimal ? { amount: spec } : spec;
        const txn = Decimal.of(s.amount);
        const currency = s.currency ?? baseCurrency;
        const rate = s.fxRate !== undefined ? Decimal.of(s.fxRate) : await rateFor(currency);
        const fn = (s.functional !== undefined ? Decimal.of(s.functional) : txn.mul(rate)).round(4);
        if (fn.isZero()) continue;
        const rule = rules.find((r) => r.line_role === role);
        if (!rule)
          throw AppError.rule('FIN_POSTING_ROLE_UNMAPPED', `No posting rule for ${eventType} / ${role}`, {
            eventType,
            role,
          });
        const debitSide = (rule.side === 'debit') !== fn.isNegative();
        lines.push({
          accountId: p.accountOverrides?.[role] ?? rule.account_id,
          lineRole: role,
          debit: debitSide ? fn.abs() : Decimal.ZERO,
          credit: debitSide ? Decimal.ZERO : fn.abs(),
          txnCurrency: currency,
          txnAmount: txn.abs(),
          fxRate: rate,
          ...p.dimensions,
          ...p.roleDimensions?.[role],
        });
      }
      await this.balanceRounding(p.legalEntityId, lines, le.functionalCurrency);
      return this.ledger.write({
        legalEntityId: p.legalEntityId,
        journalDate: p.date,
        kind: p.kind ?? 'auto',
        eventType,
        sourceType: p.sourceType ?? null,
        sourceId: p.sourceId ?? null,
        sourceEventId: p.sourceEventId ?? null,
        postingKey: p.postingKey ?? null,
        narration: p.narration ?? eventType,
        lines,
      });
    });
  }

  /** Conversion rounding within tolerance goes to the rounding account; anything larger is an unbalanced journal. */
  private async balanceRounding(legalEntityId: string, lines: JournalLineDraft[], functional: string) {
    const diff = Decimal.sum(lines.map((l) => l.debit)).sub(Decimal.sum(lines.map((l) => l.credit)));
    if (diff.isZero()) return;
    const tol = Decimal.of(await this.ledger.setting(legalEntityId, 'gl.rounding_tolerance'));
    if (diff.abs().gt(tol))
      throw AppError.rule('FIN_JOURNAL_UNBALANCED', 'Posting amounts do not balance', {
        difference: diff.toFixed(4),
      });
    const acct = await this.ledger.accountByRole(legalEntityId, 'rounding');
    lines.push({
      accountId: acct.id,
      lineRole: 'rounding',
      debit: diff.isNegative() ? diff.abs() : Decimal.ZERO,
      credit: diff.isNegative() ? Decimal.ZERO : diff,
      txnCurrency: functional,
      txnAmount: diff.abs(),
      fxRate: Decimal.of(1),
    });
  }

  // ---------- event subscriptions ----------
  /**
   * Post journals from an outbox event type. Call from onModuleInit. The journal is idempotent per event id and
   * entity; events that cannot post yet are parked (fin.unposted_event) instead of failing the delivery.
   */
  subscribe(eventType: string, mapper: EventMapper): void {
    if (this.mappers.has(eventType)) throw new Error(`Duplicate FIN posting subscription for ${eventType}`);
    this.mappers.set(eventType, mapper);
    this.bus.subscribe(eventType, `fin.posting`, (e) => this.handleEvent(e));
  }

  private async handleEvent(e: OutboxEvent): Promise<void> {
    const mapper = this.mappers.get(e.eventType);
    if (!mapper) return;
    await this.tryPost(e, () => mapper(e));
  }

  /**
   * Build the posting input and post it. Parkable errors from either step (the mapper may raise a document first, for
   * example a GST invoice that needs a number series) park the event; they are raised by checks that run before any
   * write of that step, so the surrounding transaction stays usable.
   */
  private async tryPost(
    e: OutboxEvent,
    build: () => MappedPosting | Promise<MappedPosting>,
    postingDate?: string,
  ) {
    let input: PostingInput | null = null;
    try {
      const mapped = await build();
      const built = (Array.isArray(mapped) ? mapped : [mapped]).filter((x): x is PostingInput => !!x);
      if (!built.length) {
        // Nothing to post any more (e.g. the sale was voided before its journal could post).
        await this.db.query(
          `UPDATE fin.unposted_event SET status = 'ignored', updated_at = now(), row_version = row_version + 1
           WHERE event_id = $1 AND status = 'pending'`,
          [e.id],
        );
        return null;
      }
      let first: { id: string; journalNo: string; status: string } | null = null;
      for (const [i, b] of built.entries()) {
        input = {
          ...b,
          date: postingDate ?? b.date,
          sourceEventId: e.id,
          // One journal per event, unless the mapper keys it to a document that several events carry (one OMS
          // cancellation publishes one event per line). A re-run after a park finds the journals already posted.
          postingKey: b.postingKey ?? (i === 0 ? `event:${e.id}` : `event:${e.id}:${i}`),
        };
        const j = await this.post(e.eventType, input);
        first ??= j;
      }
      await this.db.query(
        `UPDATE fin.unposted_event SET status = 'posted', journal_id = $2, updated_at = now(), row_version = row_version + 1
         WHERE event_id = $1 AND status = 'pending'`,
        [e.id, first!.id],
      );
      return first;
    } catch (err) {
      if (!(err instanceof AppError) || !PARKABLE.has(err.code)) throw err;
      const payload = e.payload as { legalEntityId?: string; businessDate?: string };
      await this.db.query(
        `INSERT INTO fin.unposted_event (id, event_id, event_type, legal_entity_id, event_date, payload, error_code, error_message)
         VALUES ($8, $1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (event_id) DO UPDATE SET attempts = fin.unposted_event.attempts + 1, error_code = EXCLUDED.error_code,
           error_message = EXCLUDED.error_message, updated_at = now(), row_version = fin.unposted_event.row_version + 1`,
        [
          e.id,
          e.eventType,
          input?.legalEntityId ?? payload.legalEntityId ?? null,
          input?.date ?? payload.businessDate ?? e.occurredAt.slice(0, 10),
          JSON.stringify({
            event: e,
            input: input ? { ...input, amounts: serialiseAmounts(input.amounts) } : null,
          }),
          err.code,
          err.message,
          uuidv7(),
        ],
      );
      this.log.warn(`parked ${e.eventType} ${e.id}: ${err.code}`);
      return null;
    }
  }

  /** Retry parked events (job and endpoint). Optionally re-date one event (e.g. into the next open period). */
  async retryUnposted(id?: string, postingDate?: string): Promise<number> {
    const rows = await this.db.query<{
      id: string;
      event_id: string;
      event_type: string;
      payload: { event: OutboxEvent };
    }>(
      `SELECT id, event_id, event_type, payload FROM fin.unposted_event WHERE status = 'pending' AND ($1::uuid IS NULL OR id = $1)
       ORDER BY created_at LIMIT 200`,
      [id ?? null],
    );
    let posted = 0;
    for (const r of rows) {
      const mapper = this.mappers.get(r.event_type);
      if (!mapper) continue;
      const done = await this.db.tx(() =>
        this.tryPost(r.payload.event, () => mapper(r.payload.event), postingDate),
      );
      if (done) posted++;
    }
    return posted;
  }

  async retry(id: string, postingDate?: string) {
    const u = await getRow<{ legal_entity_id: string | null }>(
      this.db,
      'fin.unposted_event',
      id,
      'Unposted event',
    );
    await this.access.assert('fin.unposted.manage', { legalEntityId: u.legal_entity_id });
    await this.retryUnposted(id, postingDate);
    return toApi(await getRow(this.db, 'fin.unposted_event', id));
  }

  async ignore(id: string, reason: string) {
    return this.db.tx(async () => {
      const u = await lockRow<{ legal_entity_id: string | null; status: string }>(
        this.db,
        'fin.unposted_event',
        id,
        'Unposted event',
      );
      await this.access.assert('fin.unposted.manage', { legalEntityId: u.legal_entity_id });
      if (u.status !== 'pending') throw AppError.conflict('FIN_UNPOSTED_NOT_PENDING', `Event is ${u.status}`);
      const row = await updateRow(this.db, 'fin.unposted_event', id, { status: 'ignored' });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'fin.unposted_event',
        subjectId: id,
        after: { status: 'ignored', reason },
      });
      return toApi(row);
    });
  }

  async unposted(legalEntityId?: string) {
    const f = await this.access.scopeFilter('fin.gl.view');
    if (!f.all && legalEntityId && !f.legalEntityIds.includes(legalEntityId))
      throw AppError.forbidden('FORBIDDEN', 'Missing permission fin.gl.view for this legal entity');
    return this.db
      .query(
        `SELECT id, event_id, event_type, legal_entity_id, event_date, error_code, error_message, attempts, status, journal_id, created_at
         FROM fin.unposted_event WHERE ($1::uuid IS NULL OR legal_entity_id = $1) AND status = 'pending' ORDER BY created_at`,
        [legalEntityId ?? null],
      )
      .then(toApiAll);
  }

  // ---------- rule maintenance ----------
  async rules(legalEntityId: string, eventType?: string) {
    await this.access.assert('fin.gl.view', { legalEntityId });
    return this.db
      .query(
        `SELECT r.*, a.code AS account_code, a.name AS account_name FROM fin.posting_rule r JOIN fin.account a ON a.id = r.account_id
         WHERE r.legal_entity_id = $1 AND ($2::text IS NULL OR r.event_type = $2) ORDER BY r.event_type, r.line_role, r.valid_from DESC`,
        [legalEntityId, eventType ?? null],
      )
      .then(toApiAll);
  }

  /** Propose a rule change; it applies only after TAX_CONFIG_CHANGE approval (External Reviewer, DQ 1.7). */
  async proposeRule(v: z.infer<typeof S.PostingRuleIn>) {
    await this.access.assert('fin.posting_rule.propose', { legalEntityId: v.legalEntityId });
    return this.db.tx(async () => {
      const a = await getRow<{ legal_entity_id: string }>(this.db, 'fin.account', v.accountId, 'Account');
      if (a.legal_entity_id !== v.legalEntityId)
        throw AppError.rule('FIN_ACCOUNT_NOT_IN_ENTITY', 'Account does not belong to this legal entity');
      const row = await insertRow(this.db, 'fin.posting_rule', { ...v, status: 'pending_approval' });
      const req = await this.approvals.request({
        policyCode: 'TAX_CONFIG_CHANGE',
        subjectType: POSTING_RULE_SUBJECT,
        subjectId: row.id as string,
        legalEntityId: v.legalEntityId,
        snapshot: { ...v },
      });
      await updateRow(this.db, 'fin.posting_rule', row.id as string, { approvalRequestId: req.id });
      await this.audit.record({
        action: 'create',
        subjectType: POSTING_RULE_SUBJECT,
        subjectId: row.id as string,
        after: v,
      });
      return { ...toApi(row), approvalRequestId: req.id };
    });
  }

  async onRuleDecided(o: ApprovalOutcome, approved: boolean) {
    const r = await lockRow<{
      id: string;
      legal_entity_id: string;
      event_type: string;
      line_role: string;
      valid_from: string;
      status: string;
    }>(this.db, 'fin.posting_rule', o.subjectId, 'Posting rule');
    if (r.status !== 'pending_approval') return;
    if (approved) {
      // The open-ended rule it replaces ends the day before.
      await this.db.query(
        `UPDATE fin.posting_rule SET valid_to = ($4::date - 1), updated_at = now(), row_version = row_version + 1
         WHERE legal_entity_id = $1 AND event_type = $2 AND line_role = $3 AND status = 'approved'
           AND valid_from < $4::date AND (valid_to IS NULL OR valid_to >= $4::date)`,
        [r.legal_entity_id, r.event_type, r.line_role, r.valid_from],
      );
    }
    await updateRow(this.db, 'fin.posting_rule', r.id, { status: approved ? 'approved' : 'rejected' });
    await this.audit.record({
      action: approved ? 'approve' : 'reject',
      subjectType: POSTING_RULE_SUBJECT,
      subjectId: r.id,
      after: { status: approved ? 'approved' : 'rejected' },
    });
  }
}

function serialiseAmounts(a: Record<string, PostingAmount>) {
  return Object.fromEntries(
    Object.entries(a).map(([k, v]) => [k, typeof v === 'string' || v instanceof Decimal ? String(v) : v]),
  );
}
