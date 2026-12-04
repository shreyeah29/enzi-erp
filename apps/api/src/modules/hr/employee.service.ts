import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { ENV, type Env } from '../../platform/config/env.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { decrypt, encrypt, type Keyring, keyringFromEnv } from '../../platform/iam/crypto.js';
import { OrgService } from '../../platform/org/org.service.js';
import type * as S from './hr.schemas.js';

export interface EmployeeRow {
  id: string;
  employee_no: string;
  legal_entity_id: string;
  user_id: string | null;
  full_name: string;
  personal_phone: string | null;
  personal_email: string | null;
  employment_type: string;
  job_title: string | null;
  department: string | null;
  location_id: string | null;
  country_code: string;
  manager_employee_id: string | null;
  start_date: string;
  end_date: string | null;
  status: string;
  row_version: number;
}

interface CompRow {
  id: string;
  employee_id: string;
  pay_basis: string;
  amount_enc: Buffer;
  currency: string;
  effective_from: string;
  note: string | null;
}

export const COMPENSATION_VIEW = 'hr.compensation.view';

/** Masks a phone in lists (spec §13.1): keeps the first 3 and last 3 characters. */
export function maskPhone(p: string | null): string | null {
  if (!p) return p;
  const s = p.replace(/\s+/g, '');
  return s.length <= 6 ? '•'.repeat(s.length) : `${s.slice(0, 3)}${'•'.repeat(s.length - 6)}${s.slice(-3)}`;
}
export function maskEmail(e: string | null): string | null {
  if (!e) return e;
  const [u, d] = e.split('@');
  return `${(u ?? '').slice(0, 1)}•••@${d ?? ''}`;
}

/**
 * Employees (spec §4.17, §5.20). Compensation and bank details are RESTRICTED (§13.1, DQ 10.6): they live in their own
 * tables, are encrypted at column level, never appear in employee payloads, lists, exports, events or audit rows of
 * other subjects, and are readable only with hr.compensation.view (every read audited as view_sensitive).
 */
@Injectable()
export class EmployeeService {
  private readonly dataKey: Keyring;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(ENV) env: Env,
  ) {
    this.dataKey = keyringFromEnv(env);
  }

  // ---------- lookups used by other services and modules ----------

  async byId(id: string): Promise<EmployeeRow> {
    const r = await this.db.one<EmployeeRow>(`SELECT * FROM hr.employee WHERE id = $1`, [id]);
    if (!r) throw AppError.notFound('Employee', id);
    return r;
  }

  async byUser(userId: string): Promise<EmployeeRow | undefined> {
    return this.db.one<EmployeeRow>(`SELECT * FROM hr.employee WHERE user_id = $1`, [userId]);
  }

  /** The current user's employee record (Field self-service). */
  async me(): Promise<EmployeeRow> {
    const uid = this.access.requireUserId();
    const e = await this.byUser(uid);
    if (!e) throw AppError.rule('HR_NO_EMPLOYEE_RECORD', 'Your login is not linked to an employee record');
    return e;
  }

  /**
   * The user id of the reporting manager of the employee linked to `userId`, or null (no employee record, no manager,
   * or the manager has no login). Public: CTL uses it to notify an exception owner's manager.
   */
  async managerOf(userId: string): Promise<string | null> {
    const r = await this.db.one<{ user_id: string | null }>(
      `SELECT m.user_id FROM hr.employee e JOIN hr.employee m ON m.id = e.manager_employee_id
       WHERE e.user_id = $1 AND m.status = 'active'`,
      [userId],
    );
    return r?.user_id ?? null;
  }

  /** Employee ids that report directly to the employee. */
  async directReports(employeeId: string): Promise<string[]> {
    const rows = await this.db.query<{ id: string }>(
      `SELECT id FROM hr.employee WHERE manager_employee_id = $1`,
      [employeeId],
    );
    return rows.map((r) => r.id);
  }

  // ---------- employees ----------

  private async assertManager(employeeId: string | null, managerId: string | null | undefined) {
    if (!managerId) return;
    if (employeeId && managerId === employeeId)
      throw AppError.rule('HR_MANAGER_CYCLE', 'An employee cannot report to themselves');
    const m = await this.db.one<{ status: string }>(`SELECT status FROM hr.employee WHERE id = $1`, [
      managerId,
    ]);
    if (!m) throw AppError.notFound('Manager employee', managerId);
    if (m.status !== 'active') throw AppError.rule('HR_MANAGER_INACTIVE', 'The manager must be active');
    if (!employeeId) return;
    const cycle = await this.db.one<{ hit: boolean }>(
      `WITH RECURSIVE chain(id, manager_employee_id, depth) AS (
         SELECT id, manager_employee_id, 0 FROM hr.employee WHERE id = $1
         UNION ALL
         SELECT e.id, e.manager_employee_id, c.depth + 1 FROM hr.employee e JOIN chain c ON e.id = c.manager_employee_id
         WHERE c.depth < 50)
       SELECT true AS hit FROM chain WHERE id = $2 LIMIT 1`,
      [managerId, employeeId],
    );
    if (cycle) throw AppError.rule('HR_MANAGER_CYCLE', 'This manager would create a reporting cycle');
  }

  private async assertUserFree(userId: string | null | undefined, employeeId: string | null) {
    if (!userId) return;
    const u = await this.db.one<{ id: string }>(`SELECT id FROM iam."user" WHERE id = $1`, [userId]);
    if (!u) throw AppError.notFound('User', userId);
    const other = await this.db.one<{ id: string }>(
      `SELECT id FROM hr.employee WHERE user_id = $1 AND id IS DISTINCT FROM $2`,
      [userId, employeeId],
    );
    if (other) throw AppError.conflict('HR_USER_ALREADY_LINKED', 'This login is linked to another employee');
  }

  private async assertLocation(legalEntityId: string, locationId: string | null | undefined) {
    if (!locationId) return;
    const loc = await this.org.location(locationId);
    if (loc.legalEntityId !== legalEntityId)
      throw AppError.rule('HR_LOCATION_ENTITY_MISMATCH', 'The location belongs to another legal entity');
  }

  async create(v: S.EmployeeIn) {
    return this.db.tx(async () => {
      await this.access.assert('hr.employee.manage', {
        legalEntityId: v.legalEntityId,
        locationId: v.locationId,
      });
      await this.org.legalEntity(v.legalEntityId);
      await this.assertLocation(v.legalEntityId, v.locationId);
      await this.assertManager(null, v.managerEmployeeId);
      await this.assertUserFree(v.userId, null);
      const dup = await this.db.one(`SELECT 1 FROM hr.employee WHERE employee_no = $1`, [v.employeeNo]);
      if (dup) throw AppError.conflict('HR_EMPLOYEE_NO_TAKEN', `Employee number ${v.employeeNo} exists`);
      const row = await insertRow<EmployeeRow>(this.db, 'hr.employee', v);
      await this.audit.record({
        action: 'create',
        subjectType: 'hr.employee',
        subjectId: row.id,
        after: row,
      });
      return toApi(row);
    });
  }

  async update(id: string, v: z.infer<typeof S.EmployeePatch>, version?: number) {
    return this.db.tx(async () => {
      const before = await lockRow<EmployeeRow>(this.db, 'hr.employee', id, 'Employee');
      await this.access.assert('hr.employee.manage', {
        legalEntityId: before.legal_entity_id,
        locationId: before.location_id,
      });
      if (v.locationId !== undefined) await this.assertLocation(before.legal_entity_id, v.locationId);
      if (v.managerEmployeeId !== undefined) await this.assertManager(id, v.managerEmployeeId);
      if (v.userId !== undefined) await this.assertUserFree(v.userId, id);
      const row = await updateRow<EmployeeRow>(this.db, 'hr.employee', id, v, version);
      await this.audit.record({
        action: 'update',
        subjectType: 'hr.employee',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  private async listRows(q: z.infer<typeof S.EmployeeListQuery>) {
    const f = await this.access.scopeFilter('hr.employee.view');
    const p: unknown[] = [];
    const where = [scopeSql(f, 'e.legal_entity_id', 'e.location_id', p)];
    if (q.search) {
      p.push(q.search);
      where.push(`(e.employee_no ILIKE $${p.length} || '%' OR e.full_name ILIKE '%' || $${p.length} || '%')`);
    }
    if (q.status) where.push(`e.status = $${p.push(q.status)}`);
    if (q.legalEntityId) where.push(`e.legal_entity_id = $${p.push(q.legalEntityId)}`);
    if (q.managerEmployeeId) where.push(`e.manager_employee_id = $${p.push(q.managerEmployeeId)}`);
    p.push(q.limit);
    return this.db.query<EmployeeRow & { manager_name: string | null; manager_no: string | null }>(
      `SELECT e.*, m.full_name AS manager_name, m.employee_no AS manager_no
       FROM hr.employee e LEFT JOIN hr.employee m ON m.id = e.manager_employee_id
       WHERE ${where.join(' AND ')} ORDER BY e.employee_no LIMIT $${p.length}`,
      p,
    );
  }

  /**
   * Employee list. Personal phone and e-mail are masked (§13.1). Current compensation is added only when asked for AND
   * the caller holds hr.compensation.view; otherwise the field is simply absent (AC-45).
   */
  async list(q: z.infer<typeof S.EmployeeListQuery>) {
    const rows = await this.listRows(q);
    const out = rows.map((r) => ({
      ...toApi(r),
      personalPhone: maskPhone(r.personal_phone),
      personalEmail: maskEmail(r.personal_email),
    }));
    if (!q.includeCompensation || !(await this.access.canAnywhere(COMPENSATION_VIEW))) return out;
    const comp = await this.currentCompensation(rows.map((r) => r.id));
    await this.audit.record({
      action: 'view_sensitive',
      subjectType: 'hr.compensation',
      after: { list: true, employees: rows.length },
    });
    return out.map((e, i) => ({ ...e, currentCompensation: comp.get(rows[i]!.id) ?? null }));
  }

  async get(id: string) {
    const e = await this.byId(id);
    await this.access.assert('hr.employee.view', {
      legalEntityId: e.legal_entity_id,
      locationId: e.location_id,
    });
    const manager = e.manager_employee_id ? await this.byId(e.manager_employee_id) : null;
    return {
      ...toApi(e),
      manager: manager
        ? { id: manager.id, employeeNo: manager.employee_no, fullName: manager.full_name }
        : null,
    };
  }

  /**
   * Export (§11.3 "E"). Columns are fixed; salary columns are included only for hr.compensation.view holders. The export
   * itself is audited; salary exports are additionally audited under the restricted subject.
   */
  async export(q: z.infer<typeof S.EmployeeListQuery>) {
    const rows = await this.listRows({ ...q, limit: 1000 });
    const withComp = !!q.includeCompensation && (await this.access.canAnywhere(COMPENSATION_VIEW));
    const columns = [
      'employeeNo',
      'fullName',
      'employmentType',
      'jobTitle',
      'department',
      'countryCode',
      'managerNo',
      'startDate',
      'endDate',
      'status',
    ];
    if (withComp) columns.push('payBasis', 'salaryAmount', 'salaryCurrency', 'salaryEffectiveFrom');
    const comp = withComp ? await this.currentCompensation(rows.map((r) => r.id)) : new Map();
    const data = rows.map((r) => {
      const base: Record<string, unknown> = {
        employeeNo: r.employee_no,
        fullName: r.full_name,
        employmentType: r.employment_type,
        jobTitle: r.job_title,
        department: r.department,
        countryCode: r.country_code,
        managerNo: r.manager_no,
        startDate: r.start_date,
        endDate: r.end_date,
        status: r.status,
      };
      if (withComp) {
        const c = comp.get(r.id);
        base.payBasis = c?.payBasis ?? null;
        base.salaryAmount = c?.amount ?? null;
        base.salaryCurrency = c?.currency ?? null;
        base.salaryEffectiveFrom = c?.effectiveFrom ?? null;
      }
      return base;
    });
    await this.audit.record({
      action: 'export',
      subjectType: 'hr.employee',
      after: { rows: data.length, columns },
    });
    if (withComp)
      await this.audit.record({
        action: 'export',
        subjectType: 'hr.compensation',
        after: { rows: data.length },
      });
    return { columns, rows: data };
  }

  // ---------- compensation (RESTRICTED) ----------

  private decryptRow(r: CompRow) {
    return {
      id: r.id,
      employeeId: r.employee_id,
      payBasis: r.pay_basis,
      amount: decrypt(r.amount_enc.toString('utf8'), this.dataKey),
      currency: r.currency,
      effectiveFrom: r.effective_from,
      note: r.note,
    };
  }

  /** Current (latest effective on or before today) compensation per employee. Callers check the permission. */
  private currentCompensation(employeeIds: string[]) {
    return this.compensationAsOf(employeeIds, null);
  }

  /**
   * Compensation in force on a date (null = today) per employee. RESTRICTED: the caller must already have checked
   * hr.compensation.view and audits the read (payroll export).
   */
  async compensationAsOf(employeeIds: string[], date: string | null) {
    const out = new Map<string, ReturnType<EmployeeService['decryptRow']>>();
    if (!employeeIds.length) return out;
    const rows = await this.db.query<CompRow>(
      `SELECT DISTINCT ON (employee_id) * FROM hr.compensation
       WHERE employee_id = ANY($1::uuid[]) AND effective_from <= coalesce($2::date, current_date)
       ORDER BY employee_id, effective_from DESC`,
      [employeeIds, date],
    );
    for (const r of rows) out.set(r.employee_id, this.decryptRow(r));
    return out;
  }

  private async assertRestricted(permission: string, e: EmployeeRow) {
    await this.access.assert(permission, { legalEntityId: e.legal_entity_id, locationId: e.location_id });
  }

  async compensationHistory(employeeId: string) {
    const e = await this.byId(employeeId);
    await this.assertRestricted(COMPENSATION_VIEW, e);
    const rows = await this.db.query<CompRow>(
      `SELECT * FROM hr.compensation WHERE employee_id = $1 ORDER BY effective_from DESC`,
      [employeeId],
    );
    await this.audit.record({
      action: 'view_sensitive',
      subjectType: 'hr.compensation',
      subjectId: employeeId,
      after: { rows: rows.length },
    });
    return rows.map((r) => this.decryptRow(r));
  }

  async recordCompensation(employeeId: string, v: z.infer<typeof S.CompensationIn>) {
    return this.db.tx(async () => {
      const e = await this.byId(employeeId);
      await this.assertRestricted('hr.compensation.manage', e);
      if (v.payBasis === 'per_visit' && e.employment_type !== 'per_visit_inspector')
        throw AppError.rule('HR_PAY_BASIS_MISMATCH', 'Per-visit pay applies to per-visit inspectors only');
      const exists = await this.db.one(
        `SELECT 1 FROM hr.compensation WHERE employee_id = $1 AND effective_from = $2`,
        [employeeId, v.effectiveFrom],
      );
      if (exists)
        throw AppError.conflict(
          'HR_COMPENSATION_EXISTS',
          'A compensation record already starts on that date',
        );
      const row = await insertRow<CompRow>(this.db, 'hr.compensation', {
        employeeId,
        payBasis: v.payBasis,
        amountEnc: Buffer.from(encrypt(v.amount, this.dataKey), 'utf8'),
        currency: v.currency,
        effectiveFrom: v.effectiveFrom,
        note: v.note,
      });
      // The amount stays out of the audit trail; the subject itself is restricted in the audit viewer too.
      await this.audit.record({
        action: 'create',
        subjectType: 'hr.compensation',
        subjectId: row.id,
        after: { employeeId, payBasis: v.payBasis, currency: v.currency, effectiveFrom: v.effectiveFrom },
      });
      return this.decryptRow(row);
    });
  }

  async bank(employeeId: string) {
    const e = await this.byId(employeeId);
    await this.assertRestricted(COMPENSATION_VIEW, e);
    const r = await this.db.one<{
      id: string;
      bank_name: string;
      account_no_enc: Buffer;
      ifsc_swift_enc: Buffer;
      updated_at: Date;
    }>(`SELECT * FROM hr.employee_bank WHERE employee_id = $1`, [employeeId]);
    await this.audit.record({
      action: 'view_sensitive',
      subjectType: 'hr.compensation.bank',
      subjectId: employeeId,
    });
    if (!r) return null;
    return {
      id: r.id,
      employeeId,
      bankName: r.bank_name,
      accountNo: decrypt(r.account_no_enc.toString('utf8'), this.dataKey),
      ifscSwift: decrypt(r.ifsc_swift_enc.toString('utf8'), this.dataKey),
      updatedAt: r.updated_at.toISOString(),
    };
  }

  async setBank(employeeId: string, v: z.infer<typeof S.BankIn>) {
    return this.db.tx(async () => {
      const e = await this.byId(employeeId);
      await this.assertRestricted('hr.compensation.manage', e);
      const enc = (s: string) => Buffer.from(encrypt(s, this.dataKey), 'utf8');
      const existing = await this.db.one<{ id: string }>(
        `SELECT id FROM hr.employee_bank WHERE employee_id = $1 FOR UPDATE`,
        [employeeId],
      );
      const values = {
        bankName: v.bankName,
        accountNoEnc: enc(v.accountNo),
        ifscSwiftEnc: enc(v.ifscSwift),
      };
      const row = existing
        ? await updateRow<{ id: string }>(this.db, 'hr.employee_bank', existing.id, values)
        : await insertRow<{ id: string }>(this.db, 'hr.employee_bank', { employeeId, ...values });
      await this.audit.record({
        action: existing ? 'update' : 'create',
        subjectType: 'hr.compensation.bank',
        subjectId: employeeId,
        after: { bankName: v.bankName, accountLast4: v.accountNo.slice(-4), by: RequestContext.userId() },
      });
      return this.bank(employeeId).then((b) => ({ ...b, id: row.id }));
    });
  }

  /** Field: own profile (no restricted data). */
  async myProfile() {
    const e = await this.me();
    const manager = e.manager_employee_id ? await this.byId(e.manager_employee_id) : null;
    return {
      ...toApi(e),
      manager: manager
        ? { id: manager.id, employeeNo: manager.employee_no, fullName: manager.full_name }
        : null,
    };
  }

  /** Field: the caller's direct reports (line-manager view). */
  async myTeam() {
    const e = await this.me();
    const rows = await this.db.query(
      `SELECT id, employee_no, full_name, job_title, department, location_id, status FROM hr.employee
       WHERE manager_employee_id = $1 ORDER BY employee_no`,
      [e.id],
    );
    return toApiAll(rows);
  }
}
