import { Inject, Injectable, Logger } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { MessagingService } from '../../platform/msg/messaging.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { ExceptionService } from '../ctl/index.js';
import { PoService } from '../src/index.js';
import type * as S from './prd.schemas.js';
import {
  computePenalty,
  daysBetween,
  delayLifecycle,
  penaltyLifecycle,
  todayIst,
  type DelayStatus,
  type PenaltyBasis,
  type PenaltyStatus,
} from './prd.rules.js';

export const DELAY_SUBJECT = 'prd.delay';

export interface DelayRow {
  id: string;
  po_id: string;
  supplier_id: string;
  legal_entity_id: string;
  detected_on: string;
  late_after: string;
  forecast_ex_factory_date: string | null;
  actual_ex_factory_date: string | null;
  days_late: number;
  reason_code_id: string | null;
  reason_note: string | null;
  contract_id: string | null;
  penalty_basis: string | null;
  penalty_amount: string | null;
  penalty_currency: string | null;
  penalty_status: PenaltyStatus;
  penalty_warning: string | null;
  exception_id: string | null;
  status: DelayStatus;
}

/** The tracking fields `evaluate` needs (a `prd.production_order` row). */
export interface TrackedOrder {
  po_id: string;
  po_no: string;
  supplier_id: string;
  supplier_name: string;
  legal_entity_id: string;
  forecast_ex_factory_date: string | null;
  actual_ex_factory_date: string | null;
}

interface PenaltyTerms {
  contractId: string;
  penaltyBasis: PenaltyBasis;
  penaltyRatePct: string | null;
  penaltyCapPct: string | null;
}

/**
 * Delays and penalties (spec §4.6 "Delay detection", §6.3 "Delay penalty", AC-15). A delay is opened when the forecast
 * or actual ex-factory date passes the PO ex-factory date plus grace. It raises a `late_po` exception, notifies the
 * Sourcing Lead and computes the contract penalty, which the Sourcing Manager confirms or waives.
 */
@Injectable()
export class DelayService {
  private readonly log = new Logger(DelayService.name);

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(MessagingService) private readonly messaging: MessagingService,
    @Inject(PoService) private readonly pos: PoService,
    @Inject(ExceptionService) private readonly exceptions: ExceptionService,
  ) {}

  // ======================================================================================
  // detection
  // ======================================================================================
  /**
   * Called after every progress update (inside its transaction). Opens a delay, or revises the open one, when the
   * actual (or else forecast) ex-factory date is later than ex-factory + grace. Returns the open delay, if any.
   */
  async evaluate(order: TrackedOrder): Promise<Record<string, unknown> | null> {
    const terms = await this.pos.deliveryTerms(order.po_id);
    const open = await this.db.one<DelayRow>(
      `SELECT * FROM prd.delay WHERE po_id = $1 AND status = 'open' FOR UPDATE`,
      [order.po_id],
    );
    const effective = order.actual_ex_factory_date ?? order.forecast_ex_factory_date;
    if (!terms.lateAfter || !effective) return open ? toApi(open) : null;
    const daysLate = daysBetween(terms.lateAfter, effective);
    if (daysLate <= 0) return open ? toApi(open) : null; // an earlier forecast does not close a delay by itself

    const po = (await this.pos.getPo(order.po_id)) as unknown as { totalAmount: string; currency: string };
    const penalty = this.penaltyFor(terms.penalty as PenaltyTerms | null, daysLate, po.totalAmount);
    const dates = {
      lateAfter: terms.lateAfter,
      forecastExFactoryDate: order.forecast_ex_factory_date,
      actualExFactoryDate: order.actual_ex_factory_date,
      daysLate,
    };

    if (open) {
      if (open.days_late === daysLate && open.actual_ex_factory_date === order.actual_ex_factory_date)
        return toApi(open);
      // A decided penalty is not recomputed; only the dates move.
      const patch =
        open.penalty_status === 'calculated' || open.penalty_status === 'not_applicable'
          ? { ...dates, ...penalty }
          : dates;
      const row = await updateRow<DelayRow>(this.db, 'prd.delay', open.id, patch);
      await this.audit.record({
        action: 'update',
        subjectType: DELAY_SUBJECT,
        subjectId: open.id,
        before: { daysLate: open.days_late, penaltyAmount: open.penalty_amount },
        after: { daysLate, penaltyAmount: row.penalty_amount },
      });
      return toApi(row);
    }

    const row = await insertRow<DelayRow>(this.db, 'prd.delay', {
      poId: order.po_id,
      supplierId: order.supplier_id,
      legalEntityId: order.legal_entity_id,
      detectedOn: todayIst(),
      ...dates,
      ...penalty,
      penaltyCurrency: po.currency,
    });
    await this.audit.record({ action: 'create', subjectType: DELAY_SUBJECT, subjectId: row.id, after: row });

    const exceptionId = await this.raiseException(row, order);
    const final = exceptionId
      ? await updateRow<DelayRow>(this.db, 'prd.delay', row.id, { exceptionId })
      : row;

    await this.outbox.publish('prd.order.delayed', DELAY_SUBJECT, row.id, {
      delayId: row.id,
      poId: order.po_id,
      poNo: order.po_no,
      supplierId: order.supplier_id,
      legalEntityId: order.legal_entity_id,
      days: daysLate,
      reason: null,
      forecastExFactoryDate: order.forecast_ex_factory_date,
      actualExFactoryDate: order.actual_ex_factory_date,
      penaltyAmount: final.penalty_amount,
      penaltyCurrency: final.penalty_currency,
      exceptionId,
    });
    await this.notifySourcingLead(final, order, terms.exFactoryDate ?? '-');
    return toApi(final);
  }

  private penaltyFor(contract: PenaltyTerms | null, daysLate: number, basisAmount: string) {
    if (!contract)
      return {
        contractId: null,
        penaltyStatus: 'not_applicable',
        penaltyWarning: 'The PO has no contract; no penalty is calculated',
        penaltyAmount: null,
        penaltyBasisAmount: null,
        penaltyUnits: null,
      };
    const r = computePenalty({
      basis: contract.penaltyBasis,
      ratePct: contract.penaltyRatePct,
      capPct: contract.penaltyCapPct,
      daysLate,
      basisAmount,
    });
    return {
      contractId: contract.contractId,
      penaltyBasis: contract.penaltyBasis,
      penaltyRatePct: contract.penaltyRatePct,
      penaltyCapPct: contract.penaltyCapPct,
      // [ASM] The PO value basis is the PO total value at detection time.
      penaltyBasisAmount: basisAmount,
      penaltyUnits: r?.units ?? null,
      penaltyAmount: r?.amount ?? null,
      penaltyStatus: r ? 'calculated' : 'not_applicable',
      penaltyWarning: r ? null : 'The contract has no penalty clause',
    };
  }

  /** `late_po` exception (owner per CTL rule). A missing owner must not lose the factory update, so it is logged. */
  private async raiseException(row: DelayRow, order: TrackedOrder): Promise<string | null> {
    try {
      const ex = await this.exceptions.raise({
        exceptionType: 'late_po',
        sourceType: DELAY_SUBJECT,
        sourceId: row.id,
        title: `PO ${order.po_no} late by ${row.days_late} day(s) against ex-factory + grace`,
        legalEntityId: order.legal_entity_id,
        data: {
          poId: order.po_id,
          poNo: order.po_no,
          daysLate: row.days_late,
          penaltyAmount: row.penalty_amount,
          penaltyCurrency: row.penalty_currency,
        },
      });
      return ex.id;
    } catch (e) {
      if (e instanceof AppError && (e.code === 'CTL_NO_OWNER' || e.code === 'CTL_RULE_INACTIVE')) {
        this.log.warn(`late_po exception not raised for delay ${row.id}: ${e.message}`);
        return null;
      }
      throw e;
    }
  }

  /** §4.6: the delay notifies the Sourcing Lead (every active holder of the role covering the PO's entity). */
  private async notifySourcingLead(row: DelayRow, order: TrackedOrder, exFactory: string) {
    const leads = await this.db.query<{ id: string; email: string }>(
      `SELECT DISTINCT u.id, u.email FROM iam.role_assignment ra
       JOIN iam.role r ON r.id = ra.role_id AND r.code = 'SOURCING_LEAD'
       JOIN iam."user" u ON u.id = ra.user_id AND u.status = 'active'
       WHERE (ra.valid_to IS NULL OR ra.valid_to >= current_date)
         AND (ra.scope_type = 'global' OR (ra.scope_type = 'legal_entity' AND ra.scope_id = $1))`,
      [order.legal_entity_id],
    );
    for (const u of leads)
      await this.messaging.send({
        templateCode: 'PRD_ORDER_DELAYED',
        channel: 'email',
        recipient: u.email,
        userId: u.id,
        variables: {
          poNo: order.po_no,
          supplier: order.supplier_name,
          forecast: row.actual_ex_factory_date ?? row.forecast_ex_factory_date ?? '-',
          exFactory,
          days: row.days_late,
          penalty: row.penalty_amount
            ? `${row.penalty_currency} ${row.penalty_amount}`
            : (row.penalty_warning ?? 'none'),
        },
        relatedType: DELAY_SUBJECT,
        relatedId: row.id,
      });
  }

  // ======================================================================================
  // reads
  // ======================================================================================
  async list(q: z.infer<typeof S.DelayListQuery>) {
    const p: unknown[] = [];
    const where = [scopeSql(await this.access.scopeFilter('prd.view'), 'd.legal_entity_id', null, p)];
    if (q.status) where.push(`d.status = $${p.push(q.status)}`);
    if (q.penaltyStatus) where.push(`d.penalty_status = $${p.push(q.penaltyStatus)}`);
    if (q.supplierId) where.push(`d.supplier_id = $${p.push(q.supplierId)}`);
    if (q.poId) where.push(`d.po_id = $${p.push(q.poId)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT d.*, o.po_no, rc.code AS reason_code, rc.description AS reason_description
         FROM prd.delay d JOIN prd.production_order o ON o.po_id = d.po_id
         LEFT JOIN org.reason_code rc ON rc.id = d.reason_code_id
         WHERE ${where.join(' AND ')} ORDER BY d.days_late DESC, d.created_at DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }

  async get(id: string) {
    const d = await getRow<DelayRow>(this.db, 'prd.delay', id, 'Delay');
    await this.access.assert('prd.view', { legalEntityId: d.legal_entity_id });
    return this.view(id);
  }

  private async view(id: string) {
    const r = await this.db.one(
      `SELECT d.*, o.po_no, rc.code AS reason_code, rc.description AS reason_description
       FROM prd.delay d JOIN prd.production_order o ON o.po_id = d.po_id
       LEFT JOIN org.reason_code rc ON rc.id = d.reason_code_id WHERE d.id = $1`,
      [id],
    );
    return toApi(r!);
  }

  openForPo(poId: string) {
    return this.db.one<DelayRow>(`SELECT * FROM prd.delay WHERE po_id = $1 AND status = 'open'`, [poId]);
  }

  /** Report: penalties by supplier (§4.6 (e)). */
  async penaltiesBySupplier() {
    const p: unknown[] = [];
    const scope = scopeSql(await this.access.scopeFilter('prd.view'), 'd.legal_entity_id', null, p);
    return toApiAll(
      await this.db.query(
        `SELECT d.supplier_id, o.supplier_code, o.supplier_name, d.penalty_currency AS currency,
           count(*)::int AS delays, max(d.days_late) AS max_days_late,
           coalesce(sum(d.penalty_amount) FILTER (WHERE d.penalty_status = 'calculated'), 0) AS calculated,
           coalesce(sum(d.penalty_amount) FILTER (WHERE d.penalty_status IN ('confirmed','posted')), 0) AS confirmed,
           coalesce(sum(d.penalty_amount) FILTER (WHERE d.penalty_status = 'waived'), 0) AS waived
         FROM prd.delay d JOIN prd.production_order o ON o.po_id = d.po_id
         WHERE ${scope} GROUP BY d.supplier_id, o.supplier_code, o.supplier_name, d.penalty_currency
         ORDER BY o.supplier_code`,
        p,
      ),
    );
  }

  // ======================================================================================
  // actions
  // ======================================================================================
  private async lockFor(id: string, permission: string): Promise<DelayRow> {
    const d = await lockRow<DelayRow>(this.db, 'prd.delay', id, 'Delay');
    await this.access.assert(permission, { legalEntityId: d.legal_entity_id });
    return d;
  }

  /** The delay reason (mandatory before closing, §4.6 (c)). */
  async setReason(id: string, v: z.infer<typeof S.DelayReasonIn>) {
    return this.db.tx(async () => {
      const d = await this.lockFor(id, 'prd.delay.manage');
      if (d.status !== 'open') throw AppError.rule('PRD_DELAY_CLOSED', 'The delay is closed');
      const reasonCodeId = await this.org.assertReason('delay', v.reasonCode, v.note);
      await updateRow(this.db, 'prd.delay', id, { reasonCodeId, reasonNote: v.note ?? null });
      await this.audit.record({
        action: 'update',
        subjectType: DELAY_SUBJECT,
        subjectId: id,
        before: { reasonCodeId: d.reason_code_id },
        after: { reasonCodeId, reasonNote: v.note },
      });
      return this.view(id);
    });
  }

  /**
   * Sourcing Manager confirms the penalty; FIN raises the supplier debit note from `prd.penalty.confirmed`.
   * [ASM] Only once the actual ex-factory date is known, because §6.3 computes the final penalty from it.
   */
  async confirmPenalty(id: string, note?: string) {
    return this.db.tx(async () => {
      const d = await this.lockFor(id, 'prd.penalty.confirm');
      const r = penaltyLifecycle.transition(d.penalty_status, 'confirm');
      if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
      if (!d.actual_ex_factory_date)
        throw AppError.rule(
          'PRD_PENALTY_NOT_FINAL',
          'The penalty is final only when the actual ex-factory date is recorded',
        );
      await this.decide(d, r.value, note ?? null);
      await this.outbox.publish('prd.penalty.confirmed', DELAY_SUBJECT, id, {
        delayId: id,
        poId: d.po_id,
        supplierId: d.supplier_id,
        legalEntityId: d.legal_entity_id,
        amount: d.penalty_amount,
        currency: d.penalty_currency,
        daysLate: d.days_late,
        contractId: d.contract_id,
      });
      return this.view(id);
    });
  }

  async waivePenalty(id: string, note: string) {
    return this.db.tx(async () => {
      const d = await this.lockFor(id, 'prd.penalty.confirm');
      const r = penaltyLifecycle.transition(d.penalty_status, 'waive');
      if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
      await this.decide(d, r.value, note);
      return this.view(id);
    });
  }

  private async decide(d: DelayRow, status: PenaltyStatus, note: string | null) {
    await updateRow(this.db, 'prd.delay', d.id, {
      penaltyStatus: status,
      penaltyDecidedBy: RequestContext.userId(),
      penaltyDecidedAt: new Date(),
      penaltyDecisionNote: note,
    });
    await this.audit.record({
      action: 'state_change',
      subjectType: DELAY_SUBJECT,
      subjectId: d.id,
      before: { penaltyStatus: d.penalty_status },
      after: { penaltyStatus: status, note },
    });
  }

  /** Close a delay: needs a reason code and a penalty decision; resolves the late_po exception. */
  async close(id: string) {
    return this.db.tx(async () => {
      const d = await this.lockFor(id, 'prd.delay.manage');
      const r = delayLifecycle.transition(d.status, 'close');
      if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
      if (!d.reason_code_id)
        throw AppError.rule('PRD_DELAY_REASON_REQUIRED', 'A delay cannot be closed without a reason code');
      if (d.penalty_status === 'calculated')
        throw AppError.rule('PRD_PENALTY_UNDECIDED', 'Confirm or waive the penalty before closing the delay');
      await updateRow(this.db, 'prd.delay', id, { status: r.value, closedAt: new Date() });
      await this.audit.record({
        action: 'state_change',
        subjectType: DELAY_SUBJECT,
        subjectId: id,
        before: { status: d.status },
        after: { status: r.value },
      });
      const charged = d.penalty_status === 'confirmed' || d.penalty_status === 'posted';
      await this.exceptions.resolveForSource(
        'late_po',
        DELAY_SUBJECT,
        id,
        charged ? 'SUPPLIER' : 'ACCEPTED',
        `Delay closed in PRD (penalty ${d.penalty_status})`,
      );
      return this.view(id);
    });
  }
}
