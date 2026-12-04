import { Inject, Injectable } from '@nestjs/common';
import { Decimal, StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { ENV, type Env } from '../../platform/config/env.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { decrypt, encrypt, type Keyring, keyringFromEnv } from '../../platform/iam/crypto.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { AttendanceService, monthBounds } from './attendance.service.js';
import { COMPENSATION_VIEW, EmployeeService } from './employee.service.js';
import { ExpenseService } from './expense.service.js';
import type * as S from './hr.schemas.js';

export type PeriodStatus = 'open' | 'inputs_locked' | 'exported' | 'results_imported' | 'posted';
type PeriodAction = 'lock' | 'reopen' | 'export' | 'import_results';
export const periodLifecycle = new StateMachine<PeriodStatus, PeriodAction>('payroll period', {
  lock: { from: ['open'], to: 'inputs_locked' },
  reopen: { from: ['inputs_locked'], to: 'open' },
  // re-exporting an exported period produces a fresh file
  export: { from: ['inputs_locked', 'exported'], to: 'exported' },
  import_results: { from: ['exported'], to: 'results_imported' },
  // `posted` is reserved for FIN once it books the salary journal from hr.payroll.results_imported.
});

interface PeriodRow {
  id: string;
  legal_entity_id: string;
  period_month: string;
  status: PeriodStatus;
  export_file_id: string | null;
  row_version: number;
}

export const PERIOD_SUBJECT = 'hr.payroll_period';
export const PAYROLL_MANAGE = 'hr.payroll.manage';

function next(from: PeriodStatus, action: PeriodAction): PeriodStatus {
  const r = periodLifecycle.transition(from, action);
  if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
  return r.value;
}

function csvCell(v: unknown): string {
  const s0 = v === null || v === undefined ? '' : String(v);
  // neutralise spreadsheet formulas and quote when needed
  const s = /^[=+\-@]/.test(s0) && !/^-?\d/.test(s0) ? `'${s0}` : s0;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const EXPORT_COLUMNS = [
  'period_month',
  'legal_entity',
  'employee_no',
  'full_name',
  'employment_type',
  'pay_basis',
  'pay_amount',
  'pay_currency',
  'days_in_month',
  'days_present',
  'days_absent',
  'weekly_offs',
  'holidays',
  'days_incomplete',
  'overtime_minutes',
  'reimbursements',
  'allowances',
  'per_visit_fees',
  'inputs_currency',
] as const;

/**
 * Payroll periods and inputs (spec §4.17 "Payroll period", §5.20, W11 §6.14; [ASM OD-12] an external payroll provider
 * fed by ENZI). Per legal entity and month: HR locks the inputs (attendance days and overtime, manager-approved claims
 * to reimburse, trip allowances and approved top-ups; per-visit fees are reserved), exports them as CSV for the provider
 * and imports the results (gross, net, employer cost). Everything here is RESTRICTED (§13.1, DQ 10.6): inputs, the
 * export and results are readable only with hr.compensation.view (Founder, HR), every read is audited as view_sensitive,
 * and the audit subjects (hr.payroll*) are hidden in the audit viewer from everyone else (AC-45). FIN receives only
 * aggregate totals in hr.payroll.results_imported.
 */
@Injectable()
export class PayrollService {
  private readonly dataKey: Keyring;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(EmployeeService) private readonly employees: EmployeeService,
    @Inject(ExpenseService) private readonly expenses: ExpenseService,
    @Inject(AttendanceService) private readonly attendance: AttendanceService,
    @Inject(ENV) env: Env,
  ) {
    this.dataKey = keyringFromEnv(env);
  }

  private async period(id: string, lock = false): Promise<PeriodRow> {
    const p = lock
      ? await lockRow<PeriodRow>(this.db, 'hr.payroll_period', id, 'Payroll period')
      : await this.db.one<PeriodRow>(`SELECT * FROM hr.payroll_period WHERE id = $1`, [id]);
    if (!p) throw AppError.notFound('Payroll period', id);
    return p;
  }

  private assert(permission: string, p: { legal_entity_id: string }) {
    return this.access.assert(permission, { legalEntityId: p.legal_entity_id });
  }

  private async transition(p: PeriodRow, action: PeriodAction, patch: Record<string, unknown> = {}) {
    const status = next(p.status, action);
    const row = await updateRow<PeriodRow>(this.db, 'hr.payroll_period', p.id, { ...patch, status });
    await this.audit.record({
      action: 'state_change',
      subjectType: PERIOD_SUBJECT,
      subjectId: p.id,
      before: { status: p.status },
      after: { status, action },
    });
    return row;
  }

  // ---------- periods ----------

  async create(v: z.infer<typeof S.PayrollPeriodIn>) {
    return this.db.tx(async () => {
      await this.access.assert(PAYROLL_MANAGE, { legalEntityId: v.legalEntityId });
      await this.org.legalEntity(v.legalEntityId);
      const periodMonth = `${v.month}-01`;
      const dup = await this.db.one(
        `SELECT 1 FROM hr.payroll_period WHERE legal_entity_id = $1 AND period_month = $2`,
        [v.legalEntityId, periodMonth],
      );
      if (dup) throw AppError.conflict('HR_PAYROLL_PERIOD_EXISTS', `A payroll period for ${v.month} exists`);
      const row = await insertRow<PeriodRow>(this.db, 'hr.payroll_period', {
        legalEntityId: v.legalEntityId,
        periodMonth,
      });
      await this.audit.record({
        action: 'create',
        subjectType: PERIOD_SUBJECT,
        subjectId: row.id,
        after: row,
      });
      return toApi(row);
    });
  }

  /** Period headers only (no amounts). */
  async list(q: z.infer<typeof S.PayrollPeriodQuery>) {
    const a = await this.access.scopeFilter(PAYROLL_MANAGE);
    const b = await this.access.scopeFilter(COMPENSATION_VIEW);
    const p: unknown[] = [];
    const where = [
      `(${scopeSql(a, 'p.legal_entity_id', null, p)} OR ${scopeSql(b, 'p.legal_entity_id', null, p)})`,
    ];
    if (q.legalEntityId) where.push(`p.legal_entity_id = $${p.push(q.legalEntityId)}`);
    if (q.status) where.push(`p.status = $${p.push(q.status)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT p.*, le.code AS legal_entity_code,
           (SELECT count(DISTINCT employee_id) FROM hr.payroll_input i WHERE i.period_id = p.id) AS employees
         FROM hr.payroll_period p JOIN org.legal_entity le ON le.id = p.legal_entity_id
         WHERE ${where.join(' AND ')} ORDER BY p.period_month DESC, le.code LIMIT $${p.length}`,
        p,
      ),
    );
  }

  /** Period with its inputs per employee (RESTRICTED, audited). */
  async get(id: string) {
    const p = await this.period(id);
    await this.assert(COMPENSATION_VIEW, p);
    const inputs = await this.db.query(
      `SELECT i.*, e.employee_no, e.full_name AS employee_name FROM hr.payroll_input i JOIN hr.employee e ON e.id = i.employee_id
       WHERE i.period_id = $1 ORDER BY e.employee_no, i.input_type, i.created_at`,
      [id],
    );
    await this.audit.record({
      action: 'view_sensitive',
      subjectType: 'hr.payroll_input',
      subjectId: id,
      after: { rows: inputs.length },
    });
    return {
      ...toApi(p),
      allowedActions: periodLifecycle.allowedActions(p.status),
      inputs: toApiAll(inputs),
    };
  }

  // ---------- lock inputs ----------

  /**
   * Lock the month's inputs (W11 "HR: lock payroll inputs for month"). Attendance for the month is re-derived first; a
   * day still `incomplete` (missing punch) blocks the lock until HR corrects it. Claims move to included_in_payroll;
   * trips and top-ups are taken once (a unique source index). Money inputs are in the entity's functional currency;
   * foreign-currency allowances convert at the reference rate on the trip start (top-up: approval) date.
   */
  async lockInputs(id: string) {
    return this.db.tx(async () => {
      const p = await this.period(id, true);
      await this.assert(PAYROLL_MANAGE, p);
      next(p.status, 'lock');
      const le = await this.org.legalEntity(p.legal_entity_id);
      const month = p.period_month.slice(0, 7);
      const { to: monthEnd } = monthBounds(month);
      const base = le.functionalCurrency;
      const att = await this.attendance.monthly(p.legal_entity_id, month, { derive: true });
      const incomplete = att.employees.filter((e) => e.incomplete > 0);
      if (incomplete.length)
        throw AppError.rule(
          'HR_ATTENDANCE_INCOMPLETE',
          'Some days have a missing punch; correct them before locking payroll inputs',
          { employees: incomplete.map((e) => ({ employeeNo: e.employeeNo, days: e.incomplete })) },
        );
      const add = (v: Record<string, unknown>) =>
        insertRow(this.db, 'hr.payroll_input', { periodId: id, ...v });
      let rows = 0;
      for (const e of att.employees) {
        if (e.employmentType === 'per_visit_inspector') continue;
        await add({
          employeeId: e.employeeId,
          inputType: 'days_worked',
          amountOrQty: String(e.present),
          detail: {
            daysInMonth: att.daysInMonth,
            present: e.present,
            absent: e.absent,
            weeklyOff: e.weeklyOff,
            holiday: e.holiday,
            workedMinutes: e.workedMinutes,
          },
        });
        rows++;
        if (e.overtimeMinutes > 0) {
          await add({
            employeeId: e.employeeId,
            inputType: 'overtime_minutes',
            amountOrQty: String(e.overtimeMinutes),
          });
          rows++;
        }
      }

      // manager-approved claims to reimburse (claims are already in the entity's functional currency)
      const claims = await this.db.query<{
        id: string;
        claim_no: string;
        employee_id: string;
        total_base: string;
        base_currency: string;
      }>(
        `SELECT c.id, c.claim_no, c.employee_id, c.total_base, c.base_currency FROM hr.expense_claim c
         JOIN hr.employee e ON e.id = c.employee_id
         WHERE e.legal_entity_id = $1 AND c.status = 'manager_approved' AND c.claim_date <= $2
         ORDER BY c.claim_no FOR UPDATE OF c`,
        [p.legal_entity_id, monthEnd],
      );
      for (const c of claims) {
        await add({
          employeeId: c.employee_id,
          inputType: 'reimbursement',
          amountOrQty: c.total_base,
          currency: c.base_currency,
          sourceType: 'hr.expense_claim',
          sourceId: c.id,
          detail: { claimNo: c.claim_no },
        });
        rows++;
      }
      await this.expenses.applyPayrollAction(
        claims.map((c) => c.id),
        'include_in_payroll',
        id,
      );

      // trip allowances and approved top-ups not yet paid through payroll
      const trips = await this.db.query<{
        id: string;
        trip_no: string;
        employee_id: string;
        allowance_amount: string;
        currency: string;
        start_date: string;
      }>(
        `SELECT t.id, t.trip_no, t.employee_id, t.allowance_amount, t.currency, t.start_date FROM hr.trip t
         JOIN hr.employee e ON e.id = t.employee_id
         WHERE e.legal_entity_id = $1 AND t.status IN ('approved','closed') AND t.start_date <= $2 AND t.allowance_amount > 0
           AND NOT EXISTS (SELECT 1 FROM hr.payroll_input i WHERE i.source_type = 'hr.trip' AND i.source_id = t.id)
         ORDER BY t.trip_no`,
        [p.legal_entity_id, monthEnd],
      );
      for (const t of trips) {
        const rate = await this.org.fxRate(t.currency, base, t.start_date);
        await add({
          employeeId: t.employee_id,
          inputType: 'allowance',
          amountOrQty: Decimal.of(t.allowance_amount).mul(rate).round(4).toFixed(4),
          currency: base,
          sourceType: 'hr.trip',
          sourceId: t.id,
          detail: {
            tripNo: t.trip_no,
            amount: t.allowance_amount,
            currency: t.currency,
            rate: rate.toString(),
          },
        });
        rows++;
      }
      const topups = await this.db.query<{
        id: string;
        employee_id: string;
        trip_no: string;
        amount: string;
        currency: string;
        decided_on: string;
      }>(
        `SELECT a.id, t.employee_id, t.trip_no, a.amount, t.currency, (a.decided_at AT TIME ZONE $3)::date AS decided_on
         FROM hr.allowance_topup a JOIN hr.trip t ON t.id = a.trip_id JOIN hr.employee e ON e.id = t.employee_id
         WHERE e.legal_entity_id = $1 AND a.status = 'approved' AND (a.decided_at AT TIME ZONE $3)::date <= $2
           AND NOT EXISTS (SELECT 1 FROM hr.payroll_input i WHERE i.source_type = 'hr.allowance_topup' AND i.source_id = a.id)
         ORDER BY a.decided_at`,
        [p.legal_entity_id, monthEnd, le.timezone],
      );
      for (const a of topups) {
        const rate = await this.org.fxRate(a.currency, base, a.decided_on);
        await add({
          employeeId: a.employee_id,
          inputType: 'allowance',
          amountOrQty: Decimal.of(a.amount).mul(rate).round(4).toFixed(4),
          currency: base,
          sourceType: 'hr.allowance_topup',
          sourceId: a.id,
          detail: {
            tripNo: a.trip_no,
            topup: true,
            amount: a.amount,
            currency: a.currency,
            rate: rate.toString(),
          },
        });
        rows++;
      }

      const row = await this.transition(p, 'lock', {
        inputsLockedAt: new Date(),
        inputsLockedBy: this.access.requireUserId(),
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'hr.payroll_input',
        subjectId: id,
        after: { rows, claims: claims.length, trips: trips.length, topups: topups.length },
      });
      return { ...toApi(row), inputs: rows };
    });
  }

  /** Undo a lock before export: inputs are removed and the claims go back to manager_approved. */
  async reopen(id: string) {
    return this.db.tx(async () => {
      const p = await this.period(id, true);
      await this.assert(PAYROLL_MANAGE, p);
      next(p.status, 'reopen');
      const claims = await this.db.query<{ source_id: string }>(
        `SELECT source_id FROM hr.payroll_input WHERE period_id = $1 AND source_type = 'hr.expense_claim'`,
        [id],
      );
      await this.expenses.applyPayrollAction(
        claims.map((c) => c.source_id),
        'release',
        id,
      );
      await this.db.query(`DELETE FROM hr.payroll_input WHERE period_id = $1`, [id]);
      const row = await this.transition(p, 'reopen', { inputsLockedAt: null, inputsLockedBy: null });
      return toApi(row);
    });
  }

  // ---------- export (RESTRICTED) ----------

  /** The export rows: one per employee with inputs, plus the pay basis in force at month end. */
  private async exportRows(p: PeriodRow) {
    const le = await this.org.legalEntity(p.legal_entity_id);
    const month = p.period_month.slice(0, 7);
    const { to: monthEnd, days } = monthBounds(month);
    const inputs = await this.db.query<{
      employee_id: string;
      employee_no: string;
      full_name: string;
      employment_type: string;
      input_type: string;
      amount_or_qty: string;
      detail: Record<string, number>;
    }>(
      `SELECT i.employee_id, e.employee_no, e.full_name, e.employment_type, i.input_type, i.amount_or_qty, i.detail
       FROM hr.payroll_input i JOIN hr.employee e ON e.id = i.employee_id WHERE i.period_id = $1 ORDER BY e.employee_no`,
      [p.id],
    );
    const ids = [...new Set(inputs.map((i) => i.employee_id))];
    const comp = await this.employees.compensationAsOf(ids, monthEnd);
    const by = new Map<string, Record<string, unknown>>();
    for (const i of inputs) {
      let r = by.get(i.employee_id);
      if (!r) {
        const c = comp.get(i.employee_id);
        r = {
          period_month: month,
          legal_entity: le.code,
          employee_no: i.employee_no,
          full_name: i.full_name,
          employment_type: i.employment_type,
          pay_basis: c?.payBasis ?? '',
          pay_amount: c?.amount ?? '',
          pay_currency: c?.currency ?? '',
          days_in_month: days,
          days_present: '',
          days_absent: '',
          weekly_offs: '',
          holidays: '',
          days_incomplete: '',
          overtime_minutes: 0,
          reimbursements: Decimal.of(0),
          allowances: Decimal.of(0),
          per_visit_fees: Decimal.of(0),
          inputs_currency: le.functionalCurrency,
        };
        by.set(i.employee_id, r);
      }
      if (i.input_type === 'days_worked') {
        r.days_present = Number(i.amount_or_qty);
        r.days_absent = i.detail.absent ?? 0;
        r.weekly_offs = i.detail.weeklyOff ?? 0;
        r.holidays = i.detail.holiday ?? 0;
        r.days_incomplete = 0;
      } else if (i.input_type === 'overtime_minutes') r.overtime_minutes = Number(i.amount_or_qty);
      else {
        const key =
          i.input_type === 'reimbursement'
            ? 'reimbursements'
            : i.input_type === 'allowance'
              ? 'allowances'
              : 'per_visit_fees';
        r[key] = (r[key] as Decimal).add(i.amount_or_qty);
      }
    }
    return [...by.values()].map((r): Record<string, unknown> => ({
      ...r,
      reimbursements: (r.reimbursements as Decimal).toFixed(2),
      allowances: (r.allowances as Decimal).toFixed(2),
      per_visit_fees: (r.per_visit_fees as Decimal).toFixed(2),
    }));
  }

  /**
   * Export the locked inputs as CSV for the payroll provider (I9), stored through FilesService (retention hr_record)
   * and attached to the period. RESTRICTED: hr.compensation.view only (AC-45).
   */
  async export(id: string) {
    return this.db.tx(async () => {
      const p = await this.period(id, true);
      await this.assert(COMPENSATION_VIEW, p);
      next(p.status, 'export');
      const le = await this.org.legalEntity(p.legal_entity_id);
      const rows = await this.exportRows(p);
      const csv =
        [
          EXPORT_COLUMNS.join(','),
          ...rows.map((r) => EXPORT_COLUMNS.map((c) => csvCell(r[c])).join(',')),
        ].join('\r\n') + '\r\n';
      const data = Buffer.from(csv, 'utf8');
      const up = await this.files.createUpload({
        originalName: `payroll-inputs-${le.code}-${p.period_month.slice(0, 7)}.csv`,
        mimeType: 'text/csv',
        sizeBytes: data.length,
        retentionClass: 'hr_record',
      });
      const file = up.file as { id: string; storageKey: string };
      await this.files.storage.put(file.storageKey, data);
      await this.files.confirm(file.id);
      await this.files.attach({
        fileId: file.id,
        subjectType: PERIOD_SUBJECT,
        subjectId: id,
        purpose: 'other',
        sortOrder: 0,
      });
      const row = await this.transition(p, 'export', { exportedAt: new Date(), exportFileId: file.id });
      await this.audit.record({
        action: 'export',
        subjectType: PERIOD_SUBJECT,
        subjectId: id,
        after: { fileId: file.id, employees: rows.length, by: RequestContext.userId() },
      });
      await this.audit.record({
        action: 'export',
        subjectType: 'hr.compensation',
        after: { payrollPeriodId: id, rows: rows.length },
      });
      return {
        ...toApi(row),
        employees: rows.length,
        file: { id: file.id, ...(await this.files.downloadUrl(file.id)) },
      };
    });
  }

  /** Download link of the latest export (RESTRICTED, audited). */
  async exportFile(id: string) {
    const p = await this.period(id);
    await this.assert(COMPENSATION_VIEW, p);
    if (!p.export_file_id) throw AppError.rule('HR_PAYROLL_NOT_EXPORTED', 'The period has not been exported');
    await this.audit.record({ action: 'view_sensitive', subjectType: PERIOD_SUBJECT, subjectId: id });
    return { id: p.export_file_id, ...(await this.files.downloadUrl(p.export_file_id)) };
  }

  // ---------- results (RESTRICTED) ----------

  /**
   * Import the provider's results (gross, net, employer cost). Amounts are stored encrypted; claims in the period are
   * marked paid; FIN receives hr.payroll.results_imported with totals per currency only (no individual salary).
   */
  async importResults(id: string, v: z.infer<typeof S.PayrollResultsIn>) {
    return this.db.tx(async () => {
      const p = await this.period(id, true);
      await this.assert(PAYROLL_MANAGE, p);
      next(p.status, 'import_results');
      const nos = v.rows.map((r) => r.employeeNo);
      if (new Set(nos).size !== nos.length)
        throw AppError.rule('HR_PAYROLL_DUPLICATE_ROW', 'An employee appears more than once');
      const emps = await this.db.query<{ id: string; employee_no: string }>(
        `SELECT id, employee_no FROM hr.employee WHERE employee_no = ANY($1) AND legal_entity_id = $2`,
        [nos, p.legal_entity_id],
      );
      const byNo = new Map(emps.map((e) => [e.employee_no, e.id]));
      const unknown = nos.filter((n) => !byNo.has(n));
      if (unknown.length)
        throw AppError.rule('HR_PAYROLL_UNKNOWN_EMPLOYEE', 'Some rows are not employees of this entity', {
          employeeNos: unknown,
        });
      const enc = (s: string) => Buffer.from(encrypt(Decimal.of(s).toFixed(4), this.dataKey), 'utf8');
      const totals = new Map<
        string,
        { gross: Decimal; net: Decimal; employerCost: Decimal; employees: number }
      >();
      for (const r of v.rows) {
        if (Decimal.of(r.net).gt(r.gross))
          throw AppError.rule('HR_PAYROLL_NET_ABOVE_GROSS', `Net is above gross for ${r.employeeNo}`);
        await insertRow(this.db, 'hr.payroll_result', {
          periodId: id,
          employeeId: byNo.get(r.employeeNo),
          grossEnc: enc(r.gross),
          netEnc: enc(r.net),
          employerCostEnc: enc(r.employerCost),
          currency: r.currency,
          providerRef: r.providerRef ?? v.providerRef ?? null,
        });
        const t = totals.get(r.currency) ?? {
          gross: Decimal.of(0),
          net: Decimal.of(0),
          employerCost: Decimal.of(0),
          employees: 0,
        };
        totals.set(r.currency, {
          gross: t.gross.add(r.gross),
          net: t.net.add(r.net),
          employerCost: t.employerCost.add(r.employerCost),
          employees: t.employees + 1,
        });
      }
      const claims = await this.db.query<{ source_id: string }>(
        `SELECT source_id FROM hr.payroll_input WHERE period_id = $1 AND source_type = 'hr.expense_claim'`,
        [id],
      );
      await this.expenses.applyPayrollAction(
        claims.map((c) => c.source_id),
        'pay',
        id,
      );
      const row = await this.transition(p, 'import_results', { resultsImportedAt: new Date() });
      const aggregate = [...totals.entries()].map(([currency, t]) => ({
        currency,
        employees: t.employees,
        gross: t.gross.toFixed(4),
        net: t.net.toFixed(4),
        employerCost: t.employerCost.toFixed(4),
      }));
      await this.audit.record({
        action: 'create',
        subjectType: 'hr.payroll_result',
        subjectId: id,
        after: { rows: v.rows.length, providerRef: v.providerRef ?? null },
      });
      await this.outbox.publish('hr.payroll.results_imported', PERIOD_SUBJECT, id, {
        legalEntityId: p.legal_entity_id,
        periodMonth: p.period_month,
        totals: aggregate,
      });
      return { ...toApi(row), totals: aggregate };
    });
  }

  async results(id: string) {
    const p = await this.period(id);
    await this.assert(COMPENSATION_VIEW, p);
    const rows = await this.db.query<{
      id: string;
      employee_id: string;
      employee_no: string;
      full_name: string;
      gross_enc: Buffer;
      net_enc: Buffer;
      employer_cost_enc: Buffer;
      currency: string;
      provider_ref: string | null;
    }>(
      `SELECT r.*, e.employee_no, e.full_name FROM hr.payroll_result r JOIN hr.employee e ON e.id = r.employee_id
       WHERE r.period_id = $1 ORDER BY e.employee_no`,
      [id],
    );
    await this.audit.record({
      action: 'view_sensitive',
      subjectType: 'hr.payroll_result',
      subjectId: id,
      after: { rows: rows.length },
    });
    const d = (b: Buffer) => decrypt(b.toString('utf8'), this.dataKey);
    return rows.map((r) => ({
      id: r.id,
      employeeId: r.employee_id,
      employeeNo: r.employee_no,
      fullName: r.full_name,
      gross: d(r.gross_enc),
      net: d(r.net_enc),
      employerCost: d(r.employer_cost_enc),
      currency: r.currency,
      providerRef: r.provider_ref,
    }));
  }
}
