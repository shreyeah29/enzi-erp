import { Inject, Injectable } from '@nestjs/common';
import { Decimal, uuidv7 } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { NumberingService } from '../../platform/numbering/numbering.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { ApprovalService, type ApprovalOutcome } from '../../platform/wf/approval.service.js';
import { addDays, ApService, openAmount } from './ap.service.js';
import type * as S from './fin.schemas.js';
import { LedgerService } from './ledger.service.js';
import { PaymentRunService } from './payment-run.service.js';
import { PostingService } from './posting.service.js';

export const WRITE_OFF_SUBJECT = 'fin.write_off';

export interface Period {
  id: string;
  legalEntityId: string;
  fiscalYear: string;
  periodNo: number;
  startDate: string;
  endDate: string;
  status: 'open' | 'soft_closed' | 'closed';
}

export interface CheckResult {
  code: string;
  label: string;
  status: 'pass' | 'fail' | 'skipped';
  blocking: boolean;
  detail?: unknown;
}

/** A close check contributed by another module (POS sessions, settlements, payroll). */
export type CloseCheck = (
  legalEntityId: string,
  period: Period,
) => Promise<Omit<CheckResult, 'code' | 'label'>>;

/** §6.16 checklist items owned by modules that are not built yet; they report `skipped` until registered. */
const EXTERNAL_CHECKS: Record<string, string> = {
  pos_sessions_reconciled: 'All POS sessions are reconciled',
  settlements_matched: 'Settlement batches are matched',
  payroll_posted: 'Payroll results are posted',
};

const iso = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d));

/**
 * Month-end close (spec §6.16): checklist, FX revaluation of open foreign-currency AP and intercompany balances at the
 * month-end reference rate (auto-reversed on day 1), soft close then close (emits fin.period.closed), and write-offs
 * through WRITE_OFF approval.
 */
@Injectable()
export class CloseService {
  private readonly checks = new Map<string, { label: string; run: CloseCheck }>();

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(PostingService) private readonly posting: PostingService,
    @Inject(ApService) private readonly ap: ApService,
    @Inject(PaymentRunService) private readonly runs: PaymentRunService,
  ) {}

  /** Other modules add their close checks (e.g. POS `pos_sessions_reconciled`) in onModuleInit. */
  registerCheck(code: string, label: string, run: CloseCheck): void {
    if (this.checks.has(code)) throw new Error(`Duplicate close check ${code}`);
    this.checks.set(code, { label, run });
  }

  async period(legalEntityId: string, periodId: string): Promise<Period> {
    const p = ((await this.numbering.listPeriods(legalEntityId)) as unknown as Period[]).find(
      (x) => x.id === periodId,
    );
    if (!p) throw AppError.notFound('Fiscal period', periodId);
    return { ...p, startDate: iso(p.startDate), endDate: iso(p.endDate) };
  }

  private async periodEnding(legalEntityId: string, endDate: string): Promise<Period> {
    const p = ((await this.numbering.listPeriods(legalEntityId)) as unknown as Period[]).find(
      (x) => iso(x.endDate) === endDate && x.periodNo !== 13,
    );
    if (!p) throw AppError.rule('FIN_NOT_PERIOD_END', `${endDate} is not the last day of a fiscal period`);
    return { ...p, startDate: iso(p.startDate), endDate: iso(p.endDate) };
  }

  // ---------- FX revaluation ----------
  /** Foreign-currency open items of an entity: AP invoices and intercompany payables/receivables. */
  private async openForeignItems(legalEntityId: string, functional: string, asOf: string) {
    const ap = await this.db.query<{
      id: string;
      currency: string;
      open: string;
      rate: string;
    }>(
      `SELECT id, currency, (amount_total - amount_paid - amount_credited - amount_written_off) AS open, fx_rate AS rate
       FROM fin.supplier_invoice WHERE legal_entity_id = $1 AND status IN ('approved','partially_paid') AND currency <> $2
         AND invoice_date <= $3 AND fx_rate IS NOT NULL`,
      [legalEntityId, functional, asOf],
    );
    const ic = await this.db.query<{
      id: string;
      currency: string;
      open: string;
      rate: string;
      side: 'ic_payable' | 'ic_receivable';
    }>(
      `SELECT id, currency, (total - amount_settled) AS open, buyer_fx_rate AS rate, 'ic_payable' AS side
       FROM fin.intercompany_invoice WHERE buyer_entity_id = $1 AND status = 'posted' AND currency <> $2 AND invoice_date <= $3
       UNION ALL
       SELECT id, currency, (total - amount_settled), seller_fx_rate, 'ic_receivable'
       FROM fin.intercompany_invoice WHERE seller_entity_id = $1 AND status = 'posted' AND currency <> $2 AND invoice_date <= $3`,
      [legalEntityId, functional, asOf],
    );
    return [
      ...ap.map((r) => ({ ...r, side: 'ap' as const })),
      ...ic.filter((r) => Decimal.of(r.open).gt(0)),
    ].filter((r) => Decimal.of(r.open).gt(0));
  }

  /**
   * Revalue open foreign-currency AP and intercompany balances at the month-end reference rate (§6.16 step 2).
   * [ASM] Uses the open balance at the time of the run (close is run after month end, before later payments).
   */
  async revalue(v: z.infer<typeof S.RevalueIn>) {
    await this.access.assert('fin.fx.revalue', { legalEntityId: v.legalEntityId });
    const le = await this.org.legalEntity(v.legalEntityId);
    await this.periodEnding(le.id, v.periodEnd);
    return this.db.tx(async () => {
      const dup = await this.db.one(
        `SELECT id FROM fin.fx_revaluation WHERE legal_entity_id = $1 AND period_end = $2`,
        [le.id, v.periodEnd],
      );
      if (dup)
        throw AppError.conflict('FIN_ALREADY_REVALUED', `FX revaluation for ${v.periodEnd} already exists`);
      const items = await this.openForeignItems(le.id, le.functionalCurrency, v.periodEnd);
      const delta: Record<'ap' | 'ic_payable' | 'ic_receivable', Decimal> = {
        ap: Decimal.ZERO,
        ic_payable: Decimal.ZERO,
        ic_receivable: Decimal.ZERO,
      };
      const detail = [];
      for (const it of items) {
        const rate = await this.org.fxRate(it.currency, le.functionalCurrency, v.periodEnd);
        const d = Decimal.of(it.open).mul(rate).round(4).sub(Decimal.of(it.open).mul(it.rate).round(4));
        delta[it.side] = delta[it.side].add(d);
        detail.push({
          id: it.id,
          side: it.side,
          currency: it.currency,
          open: it.open,
          from: it.rate,
          to: rate.toString(),
          delta: d.toFixed(4),
        });
      }
      // A higher liability is a loss (debit FX); a higher receivable is a gain.
      const fx = delta.ap.add(delta.ic_payable).sub(delta.ic_receivable);
      const fn = (d: Decimal) => ({ amount: d, currency: le.functionalCurrency, fxRate: '1', functional: d });
      const revId = uuidv7();
      let journalId: string | null = null;
      let reversalId: string | null = null;
      const touched = Object.values(delta).some((d) => !d.isZero());
      if (touched) {
        const j = await this.posting.post('fin.fx_revaluation', {
          legalEntityId: le.id,
          date: v.periodEnd,
          kind: 'revaluation',
          amounts: {
            ap: fn(delta.ap),
            ic_payable: fn(delta.ic_payable),
            ic_receivable: fn(delta.ic_receivable),
            fx_unrealised: fn(fx),
          },
          sourceType: 'fin.fx_revaluation',
          sourceId: revId,
          postingKey: `fx_reval:${v.periodEnd}`,
          narration: `Unrealised FX revaluation at ${v.periodEnd}`,
        });
        journalId = j.id;
        // Auto-reverses on day 1 of the next period (§6.16 step 2).
        const rev = await this.ledger.reverseInternal(
          j.id,
          addDays(v.periodEnd, 1),
          'Auto-reversal of month-end revaluation',
        );
        reversalId = (rev.reversal as unknown as { id: string }).id;
      }
      const row = await insertRow(this.db, 'fin.fx_revaluation', {
        id: revId,
        legalEntityId: le.id,
        periodEnd: v.periodEnd,
        itemCount: items.length,
        netAmount: fx.toFixed(4),
        journalId,
        reversalJournalId: reversalId,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'fin.fx_revaluation',
        subjectId: row.id as string,
        after: { periodEnd: v.periodEnd, items: items.length, net: fx.toFixed(4) },
      });
      return { ...toApi(row), items: detail };
    });
  }

  /** Job: on the first days of a month, revalue last month for entities with a chart of accounts (if not done). */
  async revalueDue(
    today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10),
  ): Promise<number> {
    const d = new Date(`${today}T00:00:00Z`);
    const periodEnd = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0)).toISOString().slice(0, 10);
    const les = await this.db.query<{ legal_entity_id: string }>(
      `SELECT DISTINCT a.legal_entity_id FROM fin.account a WHERE a.system_role = 'fx_unrealised'
         AND NOT EXISTS (SELECT 1 FROM fin.fx_revaluation r WHERE r.legal_entity_id = a.legal_entity_id AND r.period_end = $1)`,
      [periodEnd],
    );
    let n = 0;
    for (const r of les) {
      try {
        await this.revalue({ legalEntityId: r.legal_entity_id, periodEnd });
        n++;
      } catch (e) {
        if (!(e instanceof AppError)) throw e; // e.g. a missing month-end rate: Finance runs it from the close screen
      }
    }
    return n;
  }

  // ---------- checklist and close ----------
  async checklist(legalEntityId: string, periodId: string) {
    await this.access.assert('fin.gl.view', { legalEntityId });
    const p = await this.period(legalEntityId, periodId);
    const le = await this.org.legalEntity(legalEntityId);
    const out: CheckResult[] = [];
    const runs = await this.runs.openRuns(legalEntityId, p.endDate);
    out.push({
      code: 'payment_runs_confirmed',
      label: 'Payment runs are confirmed',
      status: runs.length ? 'fail' : 'pass',
      blocking: true,
      detail: runs.map((r) => ({ runNo: r.run_no, status: r.status })),
    });
    const unposted = await this.db.query<{ id: string; event_type: string; error_code: string }>(
      `SELECT id, event_type, error_code FROM fin.unposted_event WHERE status = 'pending' AND legal_entity_id = $1 AND event_date <= $2`,
      [legalEntityId, p.endDate],
    );
    out.push({
      code: 'events_posted',
      label: 'All business events are posted',
      status: unposted.length ? 'fail' : 'pass',
      blocking: true,
      detail: unposted,
    });
    const manual = await this.db.query<{ journal_no: string }>(
      `SELECT journal_no FROM fin.journal_entry WHERE legal_entity_id = $1 AND status = 'pending_approval'
         AND journal_date BETWEEN $2 AND $3`,
      [legalEntityId, p.startDate, p.endDate],
    );
    out.push({
      code: 'manual_journals_decided',
      label: 'No manual journal is waiting for approval',
      status: manual.length ? 'fail' : 'pass',
      blocking: true,
      detail: manual.map((m) => m.journal_no),
    });
    const noLanded = await this.db.query<{ shipment_id: string; ic_invoice_no: string }>(
      `SELECT i.shipment_id, i.ic_invoice_no FROM fin.intercompany_invoice i
       WHERE i.buyer_entity_id = $1 AND i.invoice_date BETWEEN $2 AND $3
         AND NOT EXISTS (SELECT 1 FROM fin.landed_cost_posting l WHERE l.shipment_id = i.shipment_id AND l.status = 'posted')`,
      [legalEntityId, p.startDate, p.endDate],
    );
    out.push({
      code: 'landed_cost_final_or_accrued',
      label: 'Shipments cleared in the month have landed cost finalised or accrued',
      status: noLanded.length ? 'fail' : 'pass',
      blocking: true,
      detail: noLanded,
    });
    const foreign = await this.openForeignItems(legalEntityId, le.functionalCurrency, p.endDate);
    const reval = await this.db.one(
      `SELECT id FROM fin.fx_revaluation WHERE legal_entity_id = $1 AND period_end = $2`,
      [legalEntityId, p.endDate],
    );
    out.push({
      code: 'fx_revaluation',
      label: 'Open foreign-currency payables and intercompany balances are revalued',
      status: !foreign.length || reval ? 'pass' : 'fail',
      blocking: true,
      detail: { openItems: foreign.length, revalued: !!reval },
    });
    for (const [code, label] of Object.entries(EXTERNAL_CHECKS))
      if (!this.checks.has(code))
        out.push({ code, label, status: 'skipped', blocking: false, detail: 'Module not installed yet' });
    for (const [code, c] of this.checks)
      out.push({ code, label: c.label, ...(await c.run(legalEntityId, p)) });
    return {
      period: p,
      ready: out.every((c) => !c.blocking || c.status !== 'fail'),
      checks: out,
    };
  }

  async softClose(periodId: string, v: z.infer<typeof S.PeriodActionIn>) {
    await this.access.assert('fin.period.close', { legalEntityId: v.legalEntityId });
    const p = await this.period(v.legalEntityId, periodId);
    if (p.status !== 'open') throw AppError.rule('FIN_PERIOD_NOT_OPEN', `Period is ${p.status}`);
    return this.db.tx(async () => {
      const row = await this.numbering.setPeriodStatus(periodId, 'soft_closed');
      // CTL produces the monthly P&L pack on soft-close (spec §7.9).
      await this.outbox.publish('fin.period.soft_closed', 'org.fiscal_period', periodId, {
        legalEntityId: v.legalEntityId,
        fiscalYear: p.fiscalYear,
        periodNo: p.periodNo,
        startDate: p.startDate,
        endDate: p.endDate,
      });
      return row;
    });
  }

  /** Close: only from soft_closed and only when every blocking checklist item passes (§6.16 step 3). */
  async close(periodId: string, v: z.infer<typeof S.PeriodActionIn>) {
    await this.access.assert('fin.period.close', { legalEntityId: v.legalEntityId });
    return this.db.tx(async () => {
      const p = await this.period(v.legalEntityId, periodId);
      if (p.status !== 'soft_closed')
        throw AppError.rule('FIN_PERIOD_NOT_SOFT_CLOSED', 'Soft-close the period before closing it');
      const list = await this.checklist(v.legalEntityId, periodId);
      if (!list.ready)
        throw AppError.rule('FIN_CLOSE_CHECKLIST', 'The period-close checklist is not complete', {
          failing: list.checks.filter((c) => c.blocking && c.status === 'fail').map((c) => c.code),
        });
      const row = await this.numbering.setPeriodStatus(periodId, 'closed');
      await this.outbox.publish('fin.period.closed', 'org.fiscal_period', periodId, {
        legalEntityId: v.legalEntityId,
        fiscalYear: p.fiscalYear,
        periodNo: p.periodNo,
        endDate: p.endDate,
      });
      return { ...row, checklist: list.checks };
    });
  }

  // ---------- write-offs ----------
  async requestWriteOff(v: z.infer<typeof S.WriteOffIn>) {
    const subject =
      v.subjectType === 'supplier_invoice'
        ? await this.ap.invoiceRow(v.subjectId)
        : await this.ap.noteRow(v.subjectId);
    await this.access.assert('fin.writeoff.request', { legalEntityId: subject.legal_entity_id });
    if (v.subjectType === 'supplier_invoice') {
      const inv = await this.ap.invoiceRow(v.subjectId);
      if (inv.status !== 'approved' && inv.status !== 'partially_paid')
        throw AppError.rule('FIN_INVOICE_NOT_OPEN', `Invoice is ${inv.status}`);
      if (Decimal.of(v.amount).gt(openAmount(inv)))
        throw AppError.rule('FIN_OVER_SETTLEMENT', 'Write-off exceeds the open balance');
    } else {
      const n = await this.ap.noteRow(v.subjectId);
      if (n.status !== 'approved' || n.supplier_invoice_id)
        throw AppError.rule('FIN_NOTE_NOT_OPEN', 'Only approved, unapplied debit notes can be written off');
      if (Decimal.of(v.amount).gt(Decimal.of(n.amount).sub(n.amount_written_off)))
        throw AppError.rule('FIN_OVER_SETTLEMENT', 'Write-off exceeds the debit note balance');
    }
    return this.db.tx(async () => {
      const row = await insertRow(this.db, 'fin.write_off', {
        ...v,
        legalEntityId: subject.legal_entity_id,
        currency: subject.currency,
      });
      const req = await this.approvals.request({
        policyCode: 'WRITE_OFF',
        subjectType: WRITE_OFF_SUBJECT,
        subjectId: row.id as string,
        legalEntityId: subject.legal_entity_id,
        snapshot: { ...v, currency: subject.currency },
      });
      await updateRow(this.db, 'fin.write_off', row.id as string, { approvalRequestId: req.id });
      await this.audit.record({
        action: 'create',
        subjectType: WRITE_OFF_SUBJECT,
        subjectId: row.id as string,
        after: v,
      });
      return { ...toApi(row), approvalRequestId: req.id };
    });
  }

  async onWriteOffDecided(o: ApprovalOutcome, approved: boolean) {
    const w = await lockRow<{
      id: string;
      legal_entity_id: string;
      subject_type: 'supplier_invoice' | 'debit_note';
      subject_id: string;
      write_off_date: string;
      currency: string;
      amount: string;
      reason: string;
      status: string;
    }>(this.db, 'fin.write_off', o.subjectId, 'Write-off');
    if (w.status !== 'pending_approval') return;
    if (!approved) {
      await updateRow(this.db, 'fin.write_off', w.id, { status: 'rejected' });
      await this.audit.record({
        action: 'reject',
        subjectType: WRITE_OFF_SUBJECT,
        subjectId: w.id,
        after: { comment: o.comment },
      });
      return;
    }
    const amount = Decimal.of(w.amount);
    let rate: string;
    let amounts: Record<string, Decimal>;
    let supplierId: string;
    if (w.subject_type === 'supplier_invoice') {
      const inv = await this.ap.applySettlement(w.subject_id, { writtenOff: amount });
      rate = inv.fx_rate ?? '1';
      supplierId = inv.supplier_id;
      amounts = { ap: amount, other_income: amount }; // small payable balance released to income
    } else {
      const n = await this.ap.writeOffNote(w.subject_id, amount);
      rate = n.fx_rate ?? '1';
      supplierId = n.supplier_id;
      amounts = { ap: amount.neg(), write_off_expense: amount }; // supplier will not honour the debit note
    }
    const j = await this.posting.post('fin.write_off', {
      legalEntityId: w.legal_entity_id,
      date: w.write_off_date,
      currency: w.currency,
      fxRate: rate,
      amounts,
      dimensions: { supplierId },
      sourceType: WRITE_OFF_SUBJECT,
      sourceId: w.id,
      postingKey: `write_off:${w.id}`,
      narration: `Write-off: ${w.reason}`,
    });
    await updateRow(this.db, 'fin.write_off', w.id, { status: 'posted', journalId: j.id });
    await this.audit.record({
      action: 'approve',
      subjectType: WRITE_OFF_SUBJECT,
      subjectId: w.id,
      after: { status: 'posted', journalNo: j.journalNo },
    });
  }

  async writeOff(id: string) {
    const w = await getRow<{ legal_entity_id: string }>(this.db, 'fin.write_off', id, 'Write-off');
    await this.access.assert('fin.ap.view', { legalEntityId: w.legal_entity_id });
    return toApi(w);
  }

  async revaluations(legalEntityId: string) {
    await this.access.assert('fin.gl.view', { legalEntityId });
    return this.db
      .query(`SELECT * FROM fin.fx_revaluation WHERE legal_entity_id = $1 ORDER BY period_end DESC`, [
        legalEntityId,
      ])
      .then(toApiAll);
  }
}
