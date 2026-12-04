import { Inject, Injectable } from '@nestjs/common';
import { Decimal, StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { ExceptionService } from '../ctl/index.js';
import type { CloseCheck } from '../fin/index.js';
import type * as S from './pos.schemas.js';
import { COUNTED_TENDERS, TENDERS } from './pos.schemas.js';
import { RegisterService } from './register.service.js';

type Period = Parameters<CloseCheck>[1];

export type SessionStatus = 'open' | 'closing' | 'closed' | 'reconciled';
export const SessionMachine = new StateMachine<SessionStatus, 'start_close' | 'close' | 'reconcile'>(
  'POS session',
  {
    start_close: { from: ['open'], to: 'closing' },
    close: { from: ['closing'], to: 'closed' },
    reconcile: { from: ['closed'], to: 'reconciled' },
  },
);

export interface SessionRow {
  id: string;
  session_no: string;
  register_id: string;
  location_id: string;
  business_date: Date | string;
  opened_by: string;
  opening_float: string;
  counts_submitted_at: Date | null;
  status: SessionStatus;
  exception_id: string | null;
  row_version: number;
}

type CountRow = {
  tender_type: string;
  expected_amount: string;
  counted_amount: string;
  difference: string;
  denominations: unknown;
  reason_code_id: string | null;
  note: string | null;
};

/**
 * [ASM §6.13] Any non-zero difference on a counted tender raises the `session_cash_difference` exception at close
 * (threshold ₹0 until the owner sets one). HO sees it in the exception register and the reconciliation list.
 */
export const CASH_DIFFERENCE_THRESHOLD = Decimal.of('0');

export const istDate = (d = new Date()) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
const isoDate = (d: Date | string) => (d instanceof Date ? istDate(d) : String(d).slice(0, 10));

/**
 * POS sessions (spec §4.11, §6.13, AC-29). Open with a float; close in three steps: start close (sales blocked),
 * blind count per tender (the expected amounts stay hidden until the count is submitted), then close with a reason
 * for every difference. The result goes to HO (event + reconciliation list), and a difference raises a CTL exception.
 * HO Finance reconciles the closed session.
 */
@Injectable()
export class SessionService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ExceptionService) private readonly exceptions: ExceptionService,
    @Inject(RegisterService) private readonly registers: RegisterService,
  ) {}

  private async move(
    s: SessionRow,
    action: 'start_close' | 'close' | 'reconcile',
    extra: Record<string, unknown>,
  ) {
    const r = SessionMachine.transition(s.status, action);
    if (!r.ok) throw AppError.conflict(r.code, r.message, r.details);
    const row = await updateRow<SessionRow>(this.db, 'pos.session', s.id, { status: r.value, ...extra });
    await this.audit.record({
      action: 'state_change',
      subjectType: 'pos.session',
      subjectId: s.id,
      before: { status: s.status },
      after: { status: r.value, ...extra },
    });
    return row;
  }

  async lock(id: string): Promise<SessionRow> {
    return lockRow<SessionRow>(this.db, 'pos.session', id, 'Session');
  }

  async row(id: string): Promise<SessionRow> {
    const r = await this.db.one<SessionRow>(`SELECT * FROM pos.session WHERE id = $1`, [id]);
    if (!r) throw AppError.notFound('Session', id);
    return r;
  }

  async open(
    registerId: string,
    v: z.infer<typeof S.OpenSessionIn>,
    deviceToken: string | string[] | undefined,
  ) {
    return this.db.tx(async () => {
      const reg = await this.registers.row(registerId);
      await this.access.assert('pos.session.open', { locationId: reg.location_id });
      await this.registers.assertDevice(reg, deviceToken);
      const busy = await this.db.one<{ session_no: string; status: string }>(
        `SELECT session_no, status FROM pos.session WHERE register_id = $1 AND status IN ('open','closing') FOR UPDATE`,
        [registerId],
      );
      if (busy)
        throw AppError.conflict('POS_SESSION_ALREADY_OPEN', `Session ${busy.session_no} is ${busy.status}`, {
          sessionNo: busy.session_no,
        });
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('pos.session_seq')::text AS n`);
      const row = await insertRow<SessionRow>(this.db, 'pos.session', {
        sessionNo: `SES-${seq!.n.padStart(7, '0')}`,
        registerId,
        locationId: reg.location_id,
        businessDate: istDate(),
        openedBy: this.access.requireUserId(),
        openingFloat: Decimal.of(v.openingFloat).toFixed(2),
        status: 'open',
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'pos.session',
        subjectId: row.id,
        after: row,
      });
      await this.outbox.publish('pos.session.opened', 'pos.session', row.id, {
        sessionId: row.id,
        sessionNo: row.session_no,
        registerId,
        locationId: reg.location_id,
        businessDate: isoDate(row.business_date),
        openingFloat: row.opening_float,
      });
      return this.view(row, false);
    });
  }

  async current(registerId: string) {
    const reg = await this.registers.row(registerId);
    await this.access.assert('pos.session.view', { locationId: reg.location_id });
    const s = await this.db.one<SessionRow>(
      `SELECT * FROM pos.session WHERE register_id = $1 AND status IN ('open','closing')`,
      [registerId],
    );
    return s ? this.view(s, false) : null;
  }

  /** Approved tenders of completed sales, per tender type; cash adds the opening float (§6.13 step 3). */
  async expectedAmounts(s: SessionRow): Promise<Map<string, Decimal>> {
    const rows = await this.db.query<{ tender_type: string; amount: string }>(
      `SELECT p.tender_type, sum(p.amount)::text AS amount FROM pos.sale_payment p JOIN pos.sale x ON x.id = p.sale_id
       WHERE x.session_id = $1 AND x.status = 'completed' AND p.status = 'approved' GROUP BY p.tender_type`,
      [s.id],
    );
    const out = new Map<string, Decimal>(TENDERS.map((t) => [t, Decimal.ZERO]));
    for (const r of rows) out.set(r.tender_type, Decimal.of(r.amount));
    out.set('cash', out.get('cash')!.add(s.opening_float));
    return out;
  }

  private async counts(sessionId: string): Promise<CountRow[]> {
    return this.db.query<CountRow>(
      `SELECT c.tender_type, c.expected_amount, c.counted_amount, c.difference, c.denominations, c.reason_code_id, c.note,
              rc.code AS reason_code
       FROM pos.session_tender_count c LEFT JOIN org.reason_code rc ON rc.id = c.reason_code_id
       WHERE c.session_id = $1 ORDER BY array_position(ARRAY['cash','card','upi','store_credit','points'], c.tender_type)`,
      [sessionId],
    );
  }

  /** The API view. Expected amounts and differences are shown only once the blind count is in (§5.14.2). */
  async view(s: SessionRow, withCounts = true) {
    const base = toApi<Record<string, unknown>>(s);
    base.businessDate = isoDate(s.business_date);
    if (!withCounts) return base;
    const salesCount = await this.db.one<{ n: number; open_carts: number }>(
      `SELECT count(*) FILTER (WHERE status = 'completed')::int AS n, count(*) FILTER (WHERE status = 'cart')::int AS open_carts
       FROM pos.sale WHERE session_id = $1`,
      [s.id],
    );
    const counts = s.counts_submitted_at ? toApiAll(await this.counts(s.id)) : [];
    return { ...base, completedSales: salesCount!.n, openCarts: salesCount!.open_carts, counts };
  }

  async get(id: string) {
    const s = await this.row(id);
    await this.access.assert('pos.session.view', { locationId: s.location_id });
    return this.view(s);
  }

  /** Step 1: the cashier starts the close; new sales are blocked and carts without a tender are abandoned. */
  async startClose(id: string) {
    return this.db.tx(async () => {
      const s = await this.lock(id);
      await this.access.assert('pos.session.close', { locationId: s.location_id });
      const pending = await this.db.one<{ sale_no: string }>(
        `SELECT x.sale_no FROM pos.sale x WHERE x.session_id = $1 AND x.status = 'cart'
           AND EXISTS (SELECT 1 FROM pos.sale_payment p WHERE p.sale_id = x.id AND p.status = 'approved'
                       AND p.tender_type IN ('card','upi'))`,
        [id],
      );
      if (pending)
        throw AppError.rule(
          'POS_PENDING_CARD_PAYMENT',
          `Sale ${pending.sale_no} has an approved card / UPI payment: complete it or void the payment first`,
        );
      await this.db.query(
        `UPDATE pos.sale SET status = 'abandoned', updated_at = now(), row_version = row_version + 1
         WHERE session_id = $1 AND status = 'cart'`,
        [id],
      );
      const row = await this.move(s, 'start_close', {
        closingStartedBy: RequestContext.userId(),
        closingStartedAt: new Date(),
      });
      return this.view(row);
    });
  }

  /**
   * Step 2: blind count. Cash by denomination (or total), card and UPI as terminal batch totals; store credit and
   * points are system-only and are recorded at their expected value. The response reveals expected and difference.
   */
  async submitCounts(id: string, v: z.infer<typeof S.CountsIn>) {
    return this.db.tx(async () => {
      const s = await this.lock(id);
      await this.access.assert('pos.session.close', { locationId: s.location_id });
      if (s.status !== 'closing')
        throw AppError.rule('POS_SESSION_NOT_CLOSING', 'Start the close before entering the count');
      if (s.counts_submitted_at)
        throw AppError.conflict('POS_COUNT_ALREADY_SUBMITTED', 'The blind count was already submitted');
      const seen = new Set<string>();
      for (const c of v.counts) {
        if (seen.has(c.tenderType))
          throw AppError.badRequest('POS_COUNT_DUPLICATE', `${c.tenderType} is counted twice`);
        seen.add(c.tenderType);
      }
      const missing = COUNTED_TENDERS.filter((t) => !seen.has(t));
      if (missing.length)
        throw AppError.badRequest('POS_COUNT_INCOMPLETE', 'Count every tender: cash, card and UPI', {
          missing,
        });
      const expected = await this.expectedAmounts(s);
      for (const c of v.counts) {
        let counted = Decimal.of(c.countedAmount);
        if (c.tenderType === 'cash' && c.denominations) {
          const byDenom = Decimal.sum(Object.entries(c.denominations).map(([d, n]) => Decimal.of(d).mul(n)));
          if (!byDenom.eq(counted))
            throw AppError.badRequest(
              'POS_DENOMINATIONS_MISMATCH',
              'The denominations do not add up to the count',
              {
                byDenominations: byDenom.toFixed(2),
              },
            );
          counted = byDenom;
        }
        await insertRow(this.db, 'pos.session_tender_count', {
          sessionId: id,
          tenderType: c.tenderType,
          expectedAmount: expected.get(c.tenderType)!.toFixed(2),
          countedAmount: counted.toFixed(2),
          denominations: c.denominations ?? null,
        });
      }
      for (const t of ['store_credit', 'points'])
        await insertRow(this.db, 'pos.session_tender_count', {
          sessionId: id,
          tenderType: t,
          expectedAmount: expected.get(t)!.toFixed(2),
          countedAmount: expected.get(t)!.toFixed(2),
        });
      const row = await updateRow<SessionRow>(this.db, 'pos.session', id, {
        countsSubmittedBy: RequestContext.userId(),
        countsSubmittedAt: new Date(),
      });
      await this.audit.record({
        action: 'update',
        subjectType: 'pos.session',
        subjectId: id,
        after: { blindCount: v.counts },
      });
      return this.view(row);
    });
  }

  /** `GET /{id}/expected`: available only after the blind count (§8.2). */
  async expected(id: string) {
    const s = await this.row(id);
    await this.access.assert('pos.session.view', { locationId: s.location_id });
    if (!s.counts_submitted_at)
      throw AppError.forbidden('POS_COUNT_NOT_SUBMITTED', 'Expected amounts are shown after the blind count');
    return toApiAll(await this.counts(id));
  }

  /** Step 3: close. Every tender with a difference needs a reason; the result goes to HO (AC-29). */
  async close(id: string, v: z.infer<typeof S.CloseIn>) {
    return this.db.tx(async () => {
      const s = await this.lock(id);
      await this.access.assert('pos.session.close', { locationId: s.location_id });
      if (s.status !== 'closing' || !s.counts_submitted_at)
        throw AppError.rule('POS_COUNT_NOT_SUBMITTED', 'Submit the blind count before closing');
      const counts = await this.counts(id);
      const differing = counts.filter((c) => !Decimal.of(c.difference).isZero());
      const missing = differing
        .filter((c) => !v.reasons.some((r) => r.tenderType === c.tender_type))
        .map((c) => ({ tenderType: c.tender_type, difference: Decimal.of(c.difference).toFixed(2) }));
      if (missing.length)
        throw AppError.rule('POS_DIFFERENCE_REASON_REQUIRED', 'Give a reason for every difference', {
          missing,
        });
      for (const r of v.reasons) {
        const c = differing.find((x) => x.tender_type === r.tenderType);
        if (!c) continue; // a reason for a tender without difference is ignored
        const reasonId = await this.org.assertReason('cash_difference', r.reasonCode, r.note);
        await this.db.query(
          `UPDATE pos.session_tender_count SET reason_code_id = $3, note = $4, updated_at = now(), row_version = row_version + 1
           WHERE session_id = $1 AND tender_type = $2`,
          [id, r.tenderType, reasonId, r.note ?? null],
        );
      }
      const total = Decimal.sum(counts.map((c) => c.difference));
      const loc = await this.org.location(s.location_id);
      let exceptionId: string | null = null;
      const over = differing.filter((c) => Decimal.of(c.difference).abs().gt(CASH_DIFFERENCE_THRESHOLD));
      if (over.length) {
        const ex = await this.exceptions.raise({
          exceptionType: 'session_cash_difference',
          sourceType: 'pos.session',
          sourceId: id,
          title: `Session ${s.session_no} at ${loc.code}: ${over
            .map((c) => `${c.tender_type} ${Decimal.of(c.difference).toFixed(2)}`)
            .join(', ')}`,
          locationId: s.location_id,
          legalEntityId: loc.legalEntityId,
          data: {
            sessionNo: s.session_no,
            differences: over.map((c) => ({
              tenderType: c.tender_type,
              expected: c.expected_amount,
              counted: c.counted_amount,
              difference: c.difference,
            })),
          },
        });
        exceptionId = ex.id;
      }
      const row = await this.move(s, 'close', {
        closedBy: RequestContext.userId(),
        closedAt: new Date(),
        totalDifference: total.toFixed(2),
        exceptionId,
      });
      const final = await this.counts(id);
      await this.outbox.publish('pos.session.closed', 'pos.session', id, {
        sessionId: id,
        sessionNo: s.session_no,
        registerId: s.register_id,
        locationId: s.location_id,
        legalEntityId: loc.legalEntityId,
        businessDate: isoDate(s.business_date),
        openingFloat: s.opening_float,
        counts: toApiAll(final as unknown as Record<string, unknown>[]),
        totalDifference: total.toFixed(2),
        exceptionId,
      });
      return this.view(row);
    });
  }

  // ---------- HO (Back Office) ----------

  async list(q: z.infer<typeof S.SessionListQuery>) {
    const f = await this.access.scopeFilter('pos.session.view');
    const p: unknown[] = [];
    const where = [scopeSql(f, 'l.legal_entity_id', 's.location_id', p)];
    if (q.status) where.push(`s.status = $${p.push(q.status)}`);
    if (q.locationId) where.push(`s.location_id = $${p.push(q.locationId)}`);
    if (q.from) where.push(`s.business_date >= $${p.push(q.from)}`);
    if (q.to) where.push(`s.business_date <= $${p.push(q.to)}`);
    p.push(q.limit);
    const rows = await this.db.query<SessionRow & Record<string, unknown>>(
      `SELECT s.*, l.code AS location_code, r.code AS register_code
       FROM pos.session s JOIN org.location l ON l.id = s.location_id JOIN pos.register r ON r.id = s.register_id
       WHERE ${where.join(' AND ')} ORDER BY s.business_date DESC, s.session_no DESC LIMIT $${p.length}`,
      p,
    );
    return rows.map((r) => ({
      ...toApi<Record<string, unknown>>(r),
      businessDate: isoDate(r.business_date),
    }));
  }

  async reconcile(id: string, v: z.infer<typeof S.ReconcileIn>) {
    return this.db.tx(async () => {
      const s = await this.lock(id);
      await this.access.assert('pos.session.reconcile', { locationId: s.location_id });
      const row = await this.move(s, 'reconcile', {
        reconciledBy: RequestContext.userId(),
        reconciledAt: new Date(),
        reconcileNote: v.note,
        bankDepositRef: v.bankDepositRef ?? null,
      });
      const loc = await this.org.location(s.location_id);
      await this.outbox.publish('pos.session.reconciled', 'pos.session', id, {
        sessionId: id,
        sessionNo: s.session_no,
        locationId: s.location_id,
        legalEntityId: loc.legalEntityId,
        businessDate: isoDate(s.business_date),
        counts: toApiAll((await this.counts(id)) as unknown as Record<string, unknown>[]),
        note: v.note,
      });
      return this.view(row);
    });
  }

  /** FIN close check `pos_sessions_reconciled` (§6.16): every session of the entity up to period end is reconciled. */
  async closeCheck(legalEntityId: string, period: Period) {
    const open = await this.db.query<{ session_no: string; status: string; business_date: Date }>(
      `SELECT s.session_no, s.status, s.business_date FROM pos.session s JOIN org.location l ON l.id = s.location_id
       WHERE l.legal_entity_id = $1 AND s.business_date <= $2 AND s.status <> 'reconciled' ORDER BY s.business_date`,
      [legalEntityId, period.endDate],
    );
    return {
      status: open.length ? ('fail' as const) : ('pass' as const),
      blocking: true,
      detail: open.map((o) => ({
        sessionNo: o.session_no,
        status: o.status,
        businessDate: isoDate(o.business_date),
      })),
    };
  }
}
