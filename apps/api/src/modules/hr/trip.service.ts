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
import { ApprovalService, type ApprovalOutcome } from '../../platform/wf/approval.service.js';
import { EmployeeService, type EmployeeRow } from './employee.service.js';
import type * as S from './hr.schemas.js';

export type TripStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'cancelled' | 'closed';
type TripAction = 'submit' | 'approve' | 'reject' | 'cancel' | 'close';
export const tripLifecycle = new StateMachine<TripStatus, TripAction>('trip', {
  submit: { from: ['draft'], to: 'submitted' },
  approve: { from: ['submitted'], to: 'approved' },
  reject: { from: ['submitted'], to: 'rejected' },
  cancel: { from: ['draft', 'submitted'], to: 'cancelled' },
  close: { from: ['approved'], to: 'closed' },
});

type TopupStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';
type TopupAction = 'approve' | 'reject' | 'cancel';
const topupLifecycle = new StateMachine<TopupStatus, TopupAction>('allowance top-up', {
  approve: { from: ['pending'], to: 'approved' },
  reject: { from: ['pending'], to: 'rejected' },
  cancel: { from: ['pending'], to: 'cancelled' },
});

export interface TripRow {
  id: string;
  trip_no: string;
  employee_id: string;
  purpose: string;
  destination_country: string;
  destination_city: string;
  start_date: string;
  end_date: string;
  allowance_amount: string;
  currency: string;
  status: TripStatus;
  approval_request_id: string | null;
  row_version: number;
}

interface TopupRow {
  id: string;
  trip_id: string;
  amount: string;
  reason: string;
  status: TopupStatus;
  approval_request_id: string | null;
  created_by: string | null;
}

export const TRIP_SUBJECT = 'hr.trip';
export const TOPUP_SUBJECT = 'hr.allowance_topup';

function next<St extends string, A extends string>(sm: StateMachine<St, A>, from: St, action: A): St {
  const r = sm.transition(from, action);
  if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
  return r.value;
}

/**
 * Trips with a per-trip field allowance and Founder-only top-ups (spec §4.17, W11 §6.14, DQ 10.9, AC-16).
 * The line manager approves the trip; the Founder's own trips go to the Finance Controller.
 */
@Injectable()
export class TripService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(EmployeeService) private readonly employees: EmployeeService,
  ) {}

  // ---------- shared helpers (also used by ExpenseService) ----------

  /**
   * Who may see an employee's trips or claims: the employee, their line manager, or a holder of the module-wide view
   * permission in a scope covering the employee.
   */
  async canSee(e: EmployeeRow, viewPermission: string): Promise<boolean> {
    const uid = this.access.requireUserId();
    if (e.user_id === uid) return true;
    if (e.manager_employee_id) {
      const m = await this.employees.byId(e.manager_employee_id);
      if (m.user_id === uid) return true;
    }
    return this.access.can(viewPermission, { legalEntityId: e.legal_entity_id, locationId: e.location_id });
  }

  /**
   * Approval routing for an employee's own document. The Founder's documents go to `founderPolicy` (Finance
   * Controller, §4.17(c)); everyone else's go to their line manager, who must have a login. [ARCH]
   */
  async route(e: EmployeeRow, managerPolicy: string, founderPolicy: string) {
    if (e.user_id && (await this.access.hasRole(e.user_id, 'FOUNDER')))
      return { policyCode: founderPolicy, assignedDeciders: undefined, founder: true };
    const managerUser = e.manager_employee_id
      ? (await this.employees.byId(e.manager_employee_id)).user_id
      : null;
    if (!managerUser)
      throw AppError.rule(
        'HR_NO_LINE_MANAGER',
        'The employee has no line manager with a login; HR must set one before this can be approved',
      );
    return { policyCode: managerPolicy, assignedDeciders: [managerUser], founder: false };
  }

  async byId(id: string): Promise<TripRow> {
    const r = await this.db.one<TripRow>(`SELECT * FROM hr.trip WHERE id = $1`, [id]);
    if (!r) throw AppError.notFound('Trip', id);
    return r;
  }

  /** Allowance + approved top-ups, in the trip currency. */
  async cap(tripId: string): Promise<{ allowance: Decimal; topups: Decimal; currency: string }> {
    const t = await this.byId(tripId);
    const r = await this.db.one<{ s: string | null }>(
      `SELECT sum(amount) AS s FROM hr.allowance_topup WHERE trip_id = $1 AND status = 'approved'`,
      [tripId],
    );
    return { allowance: Decimal.of(t.allowance_amount), topups: Decimal.of(r?.s ?? 0), currency: t.currency };
  }

  private async visible(id: string) {
    const t = await this.byId(id);
    const e = await this.employees.byId(t.employee_id);
    if (!(await this.canSee(e, 'hr.trip.view'))) throw AppError.notFound('Trip', id);
    return { t, e };
  }

  private async assertOwner(e: EmployeeRow) {
    const uid = this.access.requireUserId();
    if (e.user_id === uid) return;
    // HR may act on behalf of an employee.
    await this.access.assert('hr.employee.manage', {
      legalEntityId: e.legal_entity_id,
      locationId: e.location_id,
    });
  }

  // ---------- trips ----------

  async create(v: z.infer<typeof S.TripIn>) {
    return this.db.tx(async () => {
      const e = v.employeeId ? await this.employees.byId(v.employeeId) : await this.employees.me();
      await this.assertOwner(e);
      if (e.status !== 'active') throw AppError.rule('HR_EMPLOYEE_INACTIVE', 'The employee is not active');
      if (v.endDate < v.startDate)
        throw AppError.badRequest('HR_TRIP_DATES', 'The trip ends before it starts');
      const currency = v.currency ?? (await this.org.legalEntity(e.legal_entity_id)).functionalCurrency;
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('hr.trip_seq') AS n`);
      const row = await insertRow<TripRow>(this.db, 'hr.trip', {
        tripNo: `TRP-${String(seq!.n).padStart(6, '0')}`,
        employeeId: e.id,
        purpose: v.purpose,
        destinationCountry: v.destinationCountry,
        destinationCity: v.destinationCity,
        startDate: v.startDate,
        endDate: v.endDate,
        allowanceAmount: v.allowanceAmount,
        currency,
      });
      await this.audit.record({ action: 'create', subjectType: TRIP_SUBJECT, subjectId: row.id, after: row });
      return toApi(row);
    });
  }

  async submit(id: string) {
    return this.db.tx(async () => {
      const t = await lockRow<TripRow>(this.db, 'hr.trip', id, 'Trip');
      const e = await this.employees.byId(t.employee_id);
      await this.assertOwner(e);
      const status = next(tripLifecycle, t.status, 'submit');
      const r = await this.route(e, 'TRIP_APPROVAL', 'TRIP_APPROVAL_FOUNDER');
      const req = await this.approvals.request({
        policyCode: r.policyCode,
        subjectType: TRIP_SUBJECT,
        subjectId: id,
        snapshot: {
          tripNo: t.trip_no,
          employeeNo: e.employee_no,
          employeeName: e.full_name,
          purpose: t.purpose,
          destination: `${t.destination_city}, ${t.destination_country}`,
          startDate: t.start_date,
          endDate: t.end_date,
          allowance: t.allowance_amount,
          currency: t.currency,
        },
        legalEntityId: e.legal_entity_id,
        locationId: e.location_id,
        assignedDeciders: r.assignedDeciders,
        excludedDeciders: e.user_id ? [e.user_id] : [],
      });
      const row = await updateRow<TripRow>(this.db, 'hr.trip', id, {
        status,
        approvalRequestId: req.id,
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: TRIP_SUBJECT,
        subjectId: id,
        before: { status: t.status },
        after: { status, approvalRequestId: req.id },
      });
      return toApi(row);
    });
  }

  async cancel(id: string) {
    return this.db.tx(async () => {
      const t = await lockRow<TripRow>(this.db, 'hr.trip', id, 'Trip');
      await this.assertOwner(await this.employees.byId(t.employee_id));
      const status = next(tripLifecycle, t.status, 'cancel');
      await this.approvals.cancelPendingFor(TRIP_SUBJECT, id);
      const row = await updateRow<TripRow>(this.db, 'hr.trip', id, { status });
      await this.audit.record({
        action: 'state_change',
        subjectType: TRIP_SUBJECT,
        subjectId: id,
        before: { status: t.status },
        after: { status },
      });
      return toApi(row);
    });
  }

  /** Closing a trip stops new claims and top-ups against it. */
  async close(id: string) {
    return this.db.tx(async () => {
      const t = await lockRow<TripRow>(this.db, 'hr.trip', id, 'Trip');
      await this.assertOwner(await this.employees.byId(t.employee_id));
      const status = next(tripLifecycle, t.status, 'close');
      const pending = await this.db.one(
        `SELECT 1 FROM hr.allowance_topup WHERE trip_id = $1 AND status = 'pending'`,
        [id],
      );
      if (pending)
        throw AppError.rule('HR_TRIP_TOPUP_PENDING', 'A top-up request is still pending on this trip');
      const row = await updateRow<TripRow>(this.db, 'hr.trip', id, { status });
      await this.audit.record({
        action: 'state_change',
        subjectType: TRIP_SUBJECT,
        subjectId: id,
        before: { status: t.status },
        after: { status },
      });
      return toApi(row);
    });
  }

  /** Approval handler (runs inside the decision transaction). */
  async onTripDecided(o: ApprovalOutcome, approved: boolean) {
    const t = await lockRow<TripRow>(this.db, 'hr.trip', o.subjectId, 'Trip');
    const status = next(tripLifecycle, t.status, approved ? 'approve' : 'reject');
    await updateRow(this.db, 'hr.trip', t.id, {
      status,
      approvedBy: approved ? o.decidedBy : null,
      approvedAt: approved ? new Date() : null,
    });
    await this.audit.record({
      action: approved ? 'approve' : 'reject',
      subjectType: TRIP_SUBJECT,
      subjectId: t.id,
      before: { status: t.status },
      after: { status, comment: o.comment },
    });
  }

  async get(id: string) {
    const { t, e } = await this.visible(id);
    const cap = await this.cap(id);
    const topups = await this.db.query(
      `SELECT * FROM hr.allowance_topup WHERE trip_id = $1 ORDER BY created_at`,
      [id],
    );
    // Trip spend vs allowance (§4.17(e)): claimed totals of live claims in their base currency.
    const spend = await this.db.query<{ base_currency: string; total: string; n: string }>(
      `SELECT base_currency, sum(total_base) AS total, count(*) AS n FROM hr.expense_claim
       WHERE trip_id = $1 AND status <> 'rejected' GROUP BY base_currency`,
      [id],
    );
    return {
      ...toApi(t),
      employee: { id: e.id, employeeNo: e.employee_no, fullName: e.full_name },
      approvedTopups: cap.topups.toFixed(4),
      cap: cap.allowance.add(cap.topups).toFixed(4),
      topups: toApiAll(topups),
      claimed: spend.map((s) => ({ currency: s.base_currency, total: s.total, claims: Number(s.n) })),
      allowedActions: tripLifecycle.allowedActions(t.status),
    };
  }

  async list(q: z.infer<typeof S.TripListQuery>) {
    const f = await this.access.scopeFilter('hr.trip.view');
    const p: unknown[] = [];
    const where = [scopeSql(f, 'e.legal_entity_id', 'e.location_id', p)];
    if (q.employeeId) where.push(`t.employee_id = $${p.push(q.employeeId)}`);
    if (q.status) where.push(`t.status = $${p.push(q.status)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT t.*, e.employee_no, e.full_name AS employee_name FROM hr.trip t JOIN hr.employee e ON e.id = t.employee_id
         WHERE ${where.join(' AND ')} ORDER BY t.start_date DESC, t.trip_no DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }

  /** Field: the caller's own trips; `team` = trips of their direct reports. */
  async mine(team = false) {
    const me = await this.employees.me();
    return toApiAll(
      await this.db.query(
        `SELECT t.*, e.employee_no, e.full_name AS employee_name FROM hr.trip t JOIN hr.employee e ON e.id = t.employee_id
         WHERE ${team ? 'e.manager_employee_id' : 't.employee_id'} = $1 ORDER BY t.start_date DESC LIMIT 200`,
        [me.id],
      ),
    );
  }

  // ---------- allowance top-ups (Founder only, DQ 10.9) ----------

  async requestTopup(tripId: string, v: z.infer<typeof S.TopupIn>) {
    return this.db.tx(async () => {
      const t = await lockRow<TripRow>(this.db, 'hr.trip', tripId, 'Trip');
      const e = await this.employees.byId(t.employee_id);
      await this.assertOwner(e);
      if (t.status !== 'approved')
        throw AppError.rule(
          'HR_TRIP_NOT_APPROVED',
          'Top-ups can be requested only on an approved, open trip',
        );
      const row = await insertRow<TopupRow>(this.db, 'hr.allowance_topup', {
        tripId,
        amount: v.amount,
        reason: v.reason,
      });
      const req = await this.approvals.request({
        policyCode: 'ALLOWANCE_TOPUP',
        subjectType: TOPUP_SUBJECT,
        subjectId: row.id,
        snapshot: {
          tripNo: t.trip_no,
          employeeNo: e.employee_no,
          employeeName: e.full_name,
          allowance: t.allowance_amount,
          amount: v.amount,
          currency: t.currency,
          reason: v.reason,
        },
        legalEntityId: e.legal_entity_id,
        locationId: e.location_id,
        excludedDeciders: e.user_id ? [e.user_id] : [],
      });
      const out = await updateRow<TopupRow>(this.db, 'hr.allowance_topup', row.id, {
        approvalRequestId: req.id,
      });
      await this.audit.record({
        action: 'create',
        subjectType: TOPUP_SUBJECT,
        subjectId: row.id,
        after: { ...out, currency: t.currency },
      });
      return { ...toApi(out), currency: t.currency };
    });
  }

  async cancelTopup(id: string) {
    return this.db.tx(async () => {
      const r = await lockRow<TopupRow>(this.db, 'hr.allowance_topup', id, 'Top-up');
      const t = await this.byId(r.trip_id);
      await this.assertOwner(await this.employees.byId(t.employee_id));
      const status = next(topupLifecycle, r.status, 'cancel');
      await this.approvals.cancelPendingFor(TOPUP_SUBJECT, id);
      const out = await updateRow(this.db, 'hr.allowance_topup', id, { status });
      await this.audit.record({
        action: 'state_change',
        subjectType: TOPUP_SUBJECT,
        subjectId: id,
        before: { status: r.status },
        after: { status },
      });
      return toApi(out);
    });
  }

  async onTopupDecided(o: ApprovalOutcome, approved: boolean) {
    const r = await lockRow<TopupRow>(this.db, 'hr.allowance_topup', o.subjectId, 'Top-up');
    const status = next(topupLifecycle, r.status, approved ? 'approve' : 'reject');
    await updateRow(this.db, 'hr.allowance_topup', r.id, {
      status,
      decidedBy: o.decidedBy,
      decidedAt: new Date(),
    });
    await this.audit.record({
      action: approved ? 'approve' : 'reject',
      subjectType: TOPUP_SUBJECT,
      subjectId: r.id,
      before: { status: r.status },
      after: { status, comment: o.comment, by: RequestContext.userId() },
    });
  }

  async listTopups(q: { status?: string; limit: number }) {
    const f = await this.access.scopeFilter('hr.trip.view');
    const p: unknown[] = [];
    const where = [scopeSql(f, 'e.legal_entity_id', 'e.location_id', p)];
    if (q.status) where.push(`a.status = $${p.push(q.status)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT a.*, t.trip_no, t.currency, e.employee_no, e.full_name AS employee_name
         FROM hr.allowance_topup a JOIN hr.trip t ON t.id = a.trip_id JOIN hr.employee e ON e.id = t.employee_id
         WHERE ${where.join(' AND ')} ORDER BY a.created_at DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }
}
