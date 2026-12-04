import { Inject, Injectable } from '@nestjs/common';
import { Decimal, StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { ApprovalService, type ApprovalOutcome } from '../../platform/wf/approval.service.js';
import { EmployeeService, type EmployeeRow } from './employee.service.js';
import type * as S from './hr.schemas.js';
import { TripService } from './trip.service.js';

export type ClaimStatus =
  'draft' | 'submitted' | 'manager_approved' | 'rejected' | 'included_in_payroll' | 'paid';
type ClaimAction = 'submit' | 'withdraw' | 'approve' | 'reject' | 'include_in_payroll' | 'release' | 'pay';
/** included_in_payroll, release (payroll period reopened) and paid are driven by payroll periods (OD-12). */
export const claimLifecycle = new StateMachine<ClaimStatus, ClaimAction>('expense claim', {
  submit: { from: ['draft'], to: 'submitted' },
  withdraw: { from: ['submitted'], to: 'draft' },
  approve: { from: ['submitted'], to: 'manager_approved' },
  reject: { from: ['submitted'], to: 'rejected' },
  include_in_payroll: { from: ['manager_approved'], to: 'included_in_payroll' },
  release: { from: ['included_in_payroll'], to: 'manager_approved' },
  pay: { from: ['included_in_payroll'], to: 'paid' },
});

interface ClaimRow {
  id: string;
  claim_no: string;
  employee_id: string;
  trip_id: string | null;
  claim_date: string;
  base_currency: string;
  total_base: string;
  over_allowance_base: string;
  description: string | null;
  status: ClaimStatus;
  approval_request_id: string | null;
  row_version: number;
}

interface LineRow {
  id: string;
  claim_id: string;
  amount_base: string;
  receipt_file_id: string | null;
}

export const CLAIM_SUBJECT = 'hr.expense_claim';
/** Claims on a trip that count against its allowance (everything except drafts and rejected claims). */
const LIVE = `('submitted','manager_approved','included_in_payroll','paid')`;

function next(from: ClaimStatus, action: ClaimAction): ClaimStatus {
  const r = claimLifecycle.transition(from, action);
  if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
  return r.value;
}

/**
 * Expense claims (spec §4.17, W11 §6.14, DQ 10.7, 10.10, 10.11). Lines in any currency are converted to the employing
 * entity's functional currency at the claim-date reference rate. A receipt is required on every line whose base amount
 * is above the configurable threshold [ASM OD-13: default 0 = every line]. The line manager checks the claim (never
 * their own); the Founder's claims go to the Finance Controller; a trip claim that takes the trip above allowance +
 * approved top-ups also needs the Founder (AC-16).
 */
@Injectable()
export class ExpenseService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(EmployeeService) private readonly employees: EmployeeService,
    @Inject(TripService) private readonly trips: TripService,
  ) {}

  // ---------- settings ----------

  async receiptThreshold(): Promise<Decimal> {
    const r = await this.db.one<{ value: string }>(
      `SELECT value FROM hr.setting WHERE key = 'receipt_required_above'`,
    );
    return Decimal.of(r?.value ?? 0);
  }

  async settings() {
    return { receiptRequiredAbove: (await this.receiptThreshold()).toFixed(4) };
  }

  async updateSettings(v: z.infer<typeof S.SettingIn>) {
    return this.db.tx(async () => {
      const before = await this.settings();
      await this.db.query(
        `INSERT INTO hr.setting (key, value, updated_by) VALUES ('receipt_required_above', $1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
        [JSON.stringify(v.receiptRequiredAbove), this.access.requireUserId()],
      );
      const after = await this.settings();
      await this.audit.record({ action: 'update', subjectType: 'hr.setting', before, after });
      return after;
    });
  }

  // ---------- helpers ----------

  private async claim(id: string): Promise<ClaimRow> {
    const r = await this.db.one<ClaimRow>(`SELECT * FROM hr.expense_claim WHERE id = $1`, [id]);
    if (!r) throw AppError.notFound('Expense claim', id);
    return r;
  }

  /** Only the claimant edits, submits or withdraws their own claim. */
  private async ownDraft(id: string, lockIt = true): Promise<{ c: ClaimRow; e: EmployeeRow }> {
    const c = lockIt
      ? await lockRow<ClaimRow>(this.db, 'hr.expense_claim', id, 'Expense claim')
      : await this.claim(id);
    const e = await this.employees.byId(c.employee_id);
    if (e.user_id !== this.access.requireUserId()) throw AppError.notFound('Expense claim', id);
    return { c, e };
  }

  private async recalc(claimId: string) {
    await this.db.query(
      `UPDATE hr.expense_claim SET total_base = coalesce((SELECT sum(amount_base) FROM hr.expense_line WHERE claim_id = $1), 0),
         updated_at = now(), row_version = row_version + 1 WHERE id = $1`,
      [claimId],
    );
  }

  private async assertTrip(tripId: string, e: EmployeeRow) {
    const t = await this.trips.byId(tripId);
    if (t.employee_id !== e.id)
      throw AppError.rule('HR_TRIP_NOT_YOURS', 'The trip belongs to another employee');
    if (t.status !== 'approved')
      throw AppError.rule('HR_TRIP_NOT_APPROVED', 'Claims can be raised only against an approved, open trip');
    return t;
  }

  // ---------- claims ----------

  async create(v: z.infer<typeof S.ClaimIn>) {
    return this.db.tx(async () => {
      const e = await this.employees.me();
      if (e.status !== 'active') throw AppError.rule('HR_EMPLOYEE_INACTIVE', 'The employee is not active');
      if (v.tripId) await this.assertTrip(v.tripId, e);
      const le = await this.org.legalEntity(e.legal_entity_id);
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('hr.expense_claim_seq') AS n`);
      const row = await insertRow<ClaimRow>(this.db, 'hr.expense_claim', {
        claimNo: `EXP-${String(seq!.n).padStart(6, '0')}`,
        employeeId: e.id,
        tripId: v.tripId ?? null,
        claimDate: v.claimDate ?? new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10),
        baseCurrency: le.functionalCurrency,
        description: v.description,
      });
      await this.audit.record({
        action: 'create',
        subjectType: CLAIM_SUBJECT,
        subjectId: row.id,
        after: row,
      });
      return toApi(row);
    });
  }

  async addLine(claimId: string, v: z.infer<typeof S.LineIn>) {
    return this.db.tx(async () => {
      const { c } = await this.ownDraft(claimId);
      if (c.status !== 'draft')
        throw AppError.rule('HR_CLAIM_NOT_DRAFT', 'Only a draft claim can be changed');
      // FX at the claim-date rate [OWN DQ 10.11].
      const rate = await this.org.fxRate(v.currency, c.base_currency, c.claim_date);
      const amountBase = Decimal.of(v.amount).mul(rate).round(4);
      const threshold = await this.receiptThreshold();
      if (!v.receiptFileId && amountBase.gt(threshold))
        throw AppError.rule(
          'HR_RECEIPT_REQUIRED',
          `A receipt photo is required for lines above ${threshold.toFixed(2)} ${c.base_currency}`,
        );
      const line = await insertRow<LineRow>(this.db, 'hr.expense_line', {
        claimId,
        category: v.category,
        spendDate: v.spendDate,
        description: v.description,
        amount: v.amount,
        currency: v.currency,
        fxRateClaimDate: rate.toFixed(8),
        amountBase: amountBase.toFixed(4),
        receiptFileId: v.receiptFileId ?? null,
      });
      if (v.receiptFileId)
        await this.files.attach({
          fileId: v.receiptFileId,
          subjectType: CLAIM_SUBJECT,
          subjectId: claimId,
          purpose: 'receipt',
          sortOrder: 0,
        });
      await this.recalc(claimId);
      await this.audit.record({
        action: 'create',
        subjectType: 'hr.expense_line',
        subjectId: line.id,
        after: line,
      });
      return this.get(claimId);
    });
  }

  async removeLine(claimId: string, lineId: string) {
    return this.db.tx(async () => {
      const { c } = await this.ownDraft(claimId);
      if (c.status !== 'draft')
        throw AppError.rule('HR_CLAIM_NOT_DRAFT', 'Only a draft claim can be changed');
      const r = await this.db.query<LineRow>(
        `DELETE FROM hr.expense_line WHERE id = $1 AND claim_id = $2 RETURNING *`,
        [lineId, claimId],
      );
      if (!r.length) throw AppError.notFound('Expense line', lineId);
      await this.recalc(claimId);
      await this.audit.record({
        action: 'delete',
        subjectType: 'hr.expense_line',
        subjectId: lineId,
        before: r[0],
      });
      return this.get(claimId);
    });
  }

  /**
   * Over-allowance check (AC-16): the trip's live claims plus this one, in base currency, against allowance + approved
   * top-ups converted at the claim-date rate. Returns the part of this claim above the cap (0 when within).
   */
  private async overAllowance(c: ClaimRow): Promise<Decimal> {
    if (!c.trip_id) return Decimal.ZERO;
    await lockRow(this.db, 'hr.trip', c.trip_id, 'Trip'); // serialise concurrent submissions on one trip
    const cap = await this.trips.cap(c.trip_id);
    const rate = await this.org.fxRate(cap.currency, c.base_currency, c.claim_date);
    const capBase = cap.allowance.add(cap.topups).mul(rate).round(4);
    const others = await this.db.one<{ s: string | null }>(
      `SELECT sum(total_base) AS s FROM hr.expense_claim
       WHERE trip_id = $1 AND id <> $2 AND status IN ${LIVE} AND base_currency = $3`,
      [c.trip_id, c.id, c.base_currency],
    );
    const total = Decimal.of(others?.s ?? 0).add(c.total_base);
    const over = total.sub(capBase);
    return over.gt(0) ? Decimal.min(over, Decimal.of(c.total_base)) : Decimal.ZERO;
  }

  async submit(id: string) {
    return this.db.tx(async () => {
      const { c, e } = await this.ownDraft(id);
      const status = next(c.status, 'submit');
      const lines = await this.db.query<LineRow>(`SELECT * FROM hr.expense_line WHERE claim_id = $1`, [id]);
      if (!lines.length) throw AppError.rule('HR_CLAIM_EMPTY', 'Add at least one expense line');
      const threshold = await this.receiptThreshold();
      const missing = lines.filter((l) => !l.receipt_file_id && Decimal.of(l.amount_base).gt(threshold));
      if (missing.length)
        throw AppError.rule('HR_RECEIPT_REQUIRED', 'Some lines need a receipt photo', {
          lineIds: missing.map((l) => l.id),
        });
      if (c.trip_id) await this.assertTrip(c.trip_id, e);
      const over = await this.overAllowance(c);
      const r = await this.trips.route(e, 'EXPENSE_CLAIM', 'EXPENSE_CLAIM_FOUNDER');
      // The Founder's own over-allowance claims stay with the Finance Controller: the Founder cannot approve their own.
      const policyCode = !r.founder && over.gt(0) ? 'EXPENSE_CLAIM_OVER_ALLOWANCE' : r.policyCode;
      const req = await this.approvals.request({
        policyCode,
        subjectType: CLAIM_SUBJECT,
        subjectId: id,
        snapshot: {
          claimNo: c.claim_no,
          employeeNo: e.employee_no,
          employeeName: e.full_name,
          claimDate: c.claim_date,
          total: c.total_base,
          currency: c.base_currency,
          lines: lines.length,
          tripId: c.trip_id,
          overAllowance: over.toFixed(4),
        },
        legalEntityId: e.legal_entity_id,
        locationId: e.location_id,
        assignedDeciders: r.assignedDeciders,
        excludedDeciders: e.user_id ? [e.user_id] : [],
      });
      const row = await updateRow<ClaimRow>(this.db, 'hr.expense_claim', id, {
        status,
        approvalRequestId: req.id,
        overAllowanceBase: over.toFixed(4),
        submittedAt: new Date(),
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: CLAIM_SUBJECT,
        subjectId: id,
        before: { status: c.status },
        after: { status, policyCode, overAllowanceBase: over.toFixed(4) },
      });
      return { ...toApi(row), policyCode };
    });
  }

  /** The claimant pulls a submitted claim back to draft; the pending approval is cancelled. */
  async withdraw(id: string) {
    return this.db.tx(async () => {
      const { c } = await this.ownDraft(id);
      const status = next(c.status, 'withdraw');
      await this.approvals.cancelPendingFor(CLAIM_SUBJECT, id);
      const row = await updateRow(this.db, 'hr.expense_claim', id, {
        status,
        approvalRequestId: null,
        overAllowanceBase: '0',
        submittedAt: null,
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: CLAIM_SUBJECT,
        subjectId: id,
        before: { status: c.status },
        after: { status },
      });
      return toApi(row);
    });
  }

  /** Approval handler (inside the decision transaction). Approval emits hr.expense_claim.approved for FIN (§4.17(d)). */
  async onDecided(o: ApprovalOutcome, approved: boolean) {
    const c = await lockRow<ClaimRow>(this.db, 'hr.expense_claim', o.subjectId, 'Expense claim');
    const status = next(c.status, approved ? 'approve' : 'reject');
    await updateRow(this.db, 'hr.expense_claim', c.id, {
      status,
      approvedBy: approved ? o.decidedBy : null,
      approvedAt: approved ? new Date() : null,
    });
    await this.audit.record({
      action: approved ? 'approve' : 'reject',
      subjectType: CLAIM_SUBJECT,
      subjectId: c.id,
      before: { status: c.status },
      after: { status, comment: o.comment },
    });
    if (approved) {
      const e = await this.employees.byId(c.employee_id);
      await this.outbox.publish('hr.expense_claim.approved', CLAIM_SUBJECT, c.id, {
        claimNo: c.claim_no,
        employeeId: c.employee_id,
        legalEntityId: e.legal_entity_id,
        tripId: c.trip_id,
        claimDate: c.claim_date,
        totalBase: c.total_base,
        baseCurrency: c.base_currency,
        overAllowanceBase: c.over_allowance_base,
        approvedBy: o.decidedBy,
      });
    }
  }

  /**
   * Payroll period hook (same module): move claims through the payroll states, audited per claim. Runs inside the
   * caller's transaction.
   */
  async applyPayrollAction(
    claimIds: string[],
    action: 'include_in_payroll' | 'release' | 'pay',
    periodId: string,
  ) {
    for (const id of claimIds) {
      const c = await lockRow<ClaimRow>(this.db, 'hr.expense_claim', id, 'Expense claim');
      const status = next(c.status, action);
      await updateRow(this.db, 'hr.expense_claim', id, { status });
      await this.audit.record({
        action: 'state_change',
        subjectType: CLAIM_SUBJECT,
        subjectId: id,
        before: { status: c.status },
        after: { status, payrollPeriodId: periodId },
      });
    }
  }

  async get(id: string) {
    const c = await this.claim(id);
    const e = await this.employees.byId(c.employee_id);
    if (!(await this.trips.canSee(e, 'hr.expense.view'))) throw AppError.notFound('Expense claim', id);
    const lines = await this.db.query(
      `SELECT * FROM hr.expense_line WHERE claim_id = $1 ORDER BY spend_date, created_at`,
      [id],
    );
    return {
      ...toApi(c),
      employee: { id: e.id, employeeNo: e.employee_no, fullName: e.full_name },
      lines: toApiAll(lines),
      receipts: await this.files.attachments(CLAIM_SUBJECT, id),
      allowedActions: claimLifecycle.allowedActions(c.status),
    };
  }

  async list(q: z.infer<typeof S.ClaimListQuery>) {
    const f = await this.access.scopeFilter('hr.expense.view');
    const p: unknown[] = [];
    const where = [scopeSql(f, 'e.legal_entity_id', 'e.location_id', p)];
    if (q.employeeId) where.push(`c.employee_id = $${p.push(q.employeeId)}`);
    if (q.tripId) where.push(`c.trip_id = $${p.push(q.tripId)}`);
    if (q.status) where.push(`c.status = $${p.push(q.status)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT c.*, e.employee_no, e.full_name AS employee_name FROM hr.expense_claim c JOIN hr.employee e ON e.id = c.employee_id
         WHERE ${where.join(' AND ')} ORDER BY c.claim_date DESC, c.claim_no DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }

  /** Field: own claims; `team` = claims of direct reports (the manager's check list). */
  async mine(team = false) {
    const me = await this.employees.me();
    return toApiAll(
      await this.db.query(
        `SELECT c.*, e.employee_no, e.full_name AS employee_name FROM hr.expense_claim c JOIN hr.employee e ON e.id = c.employee_id
         WHERE ${team ? 'e.manager_employee_id' : 'c.employee_id'} = $1 ORDER BY c.claim_date DESC LIMIT 200`,
        [me.id],
      ),
    );
  }
}
