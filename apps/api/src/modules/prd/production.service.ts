import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { MessagingService } from '../../platform/msg/messaging.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { PoService, SupplierService } from '../src/index.js';
import { DelayService } from './delay.service.js';
import type * as S from './prd.schemas.js';
import {
  addDays,
  milestoneLifecycle,
  orderLifecycle,
  todayIst,
  type MilestoneStatus,
  type OrderStatus,
} from './prd.rules.js';

export const ORDER_SUBJECT = 'prd.production_order';
export const PROGRESS_SUBJECT = 'prd.progress_update';

export interface OrderRow {
  id: string;
  po_id: string;
  po_no: string;
  po_type: string;
  supplier_id: string;
  supplier_code: string;
  supplier_name: string;
  legal_entity_id: string;
  currency: string;
  ex_factory_date: string | null;
  grace_days: number;
  forecast_ex_factory_date: string | null;
  actual_ex_factory_date: string | null;
  last_update_on: string | null;
  status: OrderStatus;
}

interface MilestoneRow {
  id: string;
  po_id: string;
  milestone_template_id: string;
  seq: number;
  planned_date: string | null;
  forecast_date: string | null;
  actual_date: string | null;
  qty_completed: number;
  status: MilestoneStatus;
  code: string;
  name: string;
  offset_days_before_ex_factory: number;
  is_ex_factory: boolean;
  auto_complete_on: string | null;
}

interface PoView {
  id: string;
  poNo: string;
  poType: string;
  supplierId: string;
  legalEntityId: string;
  currency: string;
  exFactoryDate: string | null;
  graceDays: number;
  status: string;
}

/** PO statuses in which production can be tracked. */
const TRACKABLE = ['approved', 'issued', 'in_production', 'partially_shipped', 'shipped'];

/**
 * Production tracking (spec §4.6, §5.9, §6.3): one tracking record per approved PO, milestones planned back from the
 * ex-factory date, progress updates from factory reports (Back Office and ENZI Field), and the overdue-milestone job.
 */
@Injectable()
export class ProductionService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(MessagingService) private readonly messaging: MessagingService,
    @Inject(PoService) private readonly pos: PoService,
    @Inject(SupplierService) private readonly suppliers: SupplierService,
    @Inject(DelayService) private readonly delays: DelayService,
  ) {}

  // ======================================================================================
  // milestone templates (OD-19)
  // ======================================================================================
  templates(q: z.infer<typeof S.TemplateQuery>) {
    return this.db
      .query(
        `SELECT * FROM prd.milestone_template WHERE ($1::text IS NULL OR po_type = $1) ORDER BY po_type, seq`,
        [q.poType ?? null],
      )
      .then(toApiAll);
  }

  async createTemplate(v: z.infer<typeof S.TemplateIn>) {
    return this.db.tx(async () => {
      if (await this.db.one(`SELECT 1 FROM prd.milestone_template WHERE code = $1`, [v.code]))
        throw AppError.conflict('PRD_TEMPLATE_EXISTS', `Milestone ${v.code} already exists`);
      if (v.isExFactory) await this.assertSingleExFactory(v.poType);
      const row = await insertRow(this.db, 'prd.milestone_template', v);
      await this.audit.record({
        action: 'create',
        subjectType: 'prd.milestone_template',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  async updateTemplate(id: string, v: z.infer<typeof S.TemplatePatch>, version?: number) {
    return this.db.tx(async () => {
      const before = await getRow<{ po_type: string; is_ex_factory: boolean }>(
        this.db,
        'prd.milestone_template',
        id,
        'Milestone template',
      );
      if (v.status === 'inactive' && before.is_ex_factory)
        throw AppError.rule('PRD_EX_FACTORY_REQUIRED', 'The ex-factory milestone cannot be deactivated');
      const row = await updateRow(this.db, 'prd.milestone_template', id, v, version);
      await this.audit.record({
        action: 'update',
        subjectType: 'prd.milestone_template',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  private async assertSingleExFactory(poType: string) {
    if (
      await this.db.one(
        `SELECT 1 FROM prd.milestone_template WHERE po_type = $1 AND is_ex_factory AND status = 'active'`,
        [poType],
      )
    )
      throw AppError.rule('PRD_EX_FACTORY_EXISTS', `There is already an ex-factory milestone for ${poType}`);
  }

  // ======================================================================================
  // tracking records
  // ======================================================================================
  /**
   * `src.po.approved` (and lazily on first use): create the tracking record and plan the milestones back from the PO
   * ex-factory date with the template offsets. PO types without an active template are not tracked. Idempotent.
   */
  async startTracking(poId: string): Promise<OrderRow | null> {
    return this.db.tx(async () => {
      const existing = await this.db.one<OrderRow>(`SELECT * FROM prd.production_order WHERE po_id = $1`, [
        poId,
      ]);
      if (existing) return existing;
      const po = (await this.pos.getPo(poId)) as unknown as PoView;
      if (!TRACKABLE.includes(po.status)) return null;
      const templates = await this.db.query<{
        id: string;
        seq: number;
        offset_days_before_ex_factory: number;
      }>(
        `SELECT id, seq, offset_days_before_ex_factory FROM prd.milestone_template
         WHERE po_type = $1 AND status = 'active' ORDER BY seq`,
        [po.poType],
      );
      if (!templates.length) return null;
      const supplier = await this.suppliers.row(po.supplierId);
      // Concurrent first use (event + field update) is settled by the UNIQUE (po_id).
      const ins = await this.db.query<{ id: string }>(
        `INSERT INTO prd.production_order (id, po_id, po_no, po_type, supplier_id, supplier_code, supplier_name,
           legal_entity_id, currency, ex_factory_date, grace_days, created_by, updated_by)
         VALUES (gen_random_uuid(), $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)
         ON CONFLICT (po_id) DO NOTHING RETURNING id`,
        [
          poId,
          po.poNo,
          po.poType,
          po.supplierId,
          supplier.supplier_code,
          supplier.legal_name,
          po.legalEntityId,
          po.currency,
          po.exFactoryDate,
          po.graceDays,
          RequestContext.userId(),
        ],
      );
      const order = await this.db.one<OrderRow>(`SELECT * FROM prd.production_order WHERE po_id = $1`, [
        poId,
      ]);
      if (!ins.length) return order ?? null;
      for (const t of templates)
        await insertRow(this.db, 'prd.order_milestone', {
          poId,
          milestoneTemplateId: t.id,
          seq: t.seq,
          plannedDate: po.exFactoryDate ? addDays(po.exFactoryDate, -t.offset_days_before_ex_factory) : null,
        });
      await this.audit.record({
        action: 'create',
        subjectType: ORDER_SUBJECT,
        subjectId: order!.id,
        after: order,
      });
      return order ?? null;
    });
  }

  /** `src.po.amended` with a new ex-factory date: re-plan the open milestones and re-check lateness. */
  async replan(poId: string) {
    return this.db.tx(async () => {
      const order = await this.db.one<OrderRow>(
        `SELECT * FROM prd.production_order WHERE po_id = $1 FOR UPDATE`,
        [poId],
      );
      if (!order) return;
      const terms = await this.pos.deliveryTerms(poId);
      if (terms.exFactoryDate === order.ex_factory_date && terms.graceDays === order.grace_days) return;
      await updateRow(this.db, 'prd.production_order', order.id, {
        exFactoryDate: terms.exFactoryDate,
        graceDays: terms.graceDays,
      });
      if (terms.exFactoryDate)
        await this.db.query(
          `UPDATE prd.order_milestone m SET planned_date = $2::date - t.offset_days_before_ex_factory,
             updated_at = now(), row_version = m.row_version + 1
           FROM prd.milestone_template t WHERE t.id = m.milestone_template_id AND m.po_id = $1 AND m.status <> 'done'`,
          [poId, terms.exFactoryDate],
        );
      await this.audit.record({
        action: 'update',
        subjectType: ORDER_SUBJECT,
        subjectId: order.id,
        before: { exFactoryDate: order.ex_factory_date, graceDays: order.grace_days },
        after: { exFactoryDate: terms.exFactoryDate, graceDays: terms.graceDays },
      });
      await this.delays.evaluate((await this.order(poId))!);
    });
  }

  /** `src.po.cancelled` (whole PO, nothing shipped): stop tracking. */
  async cancelTracking(poId: string) {
    return this.db.tx(async () => {
      const order = await this.db.one<OrderRow>(
        `SELECT * FROM prd.production_order WHERE po_id = $1 FOR UPDATE`,
        [poId],
      );
      if (!order || !orderLifecycle.can(order.status, 'cancel')) return;
      await this.moveOrder(order, 'cancel');
    });
  }

  private order(poId: string) {
    return this.db.one<OrderRow>(`SELECT * FROM prd.production_order WHERE po_id = $1`, [poId]);
  }

  private async orderFor(poId: string, permission: string, lock = false): Promise<OrderRow> {
    let order: OrderRow | null | undefined = await this.order(poId);
    if (!order) order = await this.startTracking(poId);
    if (!order)
      throw AppError.rule(
        'PRD_PO_NOT_TRACKED',
        'This purchase order is not approved or has no milestone template',
      );
    await this.access.assert(permission, { legalEntityId: order.legal_entity_id });
    if (lock) order = await lockRow<OrderRow>(this.db, 'prd.production_order', order.id, 'Production order');
    return order;
  }

  private async moveOrder(
    order: OrderRow,
    action: 'start' | 'ex_factory' | 'cancel',
    extra: Record<string, unknown> = {},
  ) {
    const r = orderLifecycle.transition(order.status, action);
    if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
    const row = await updateRow<OrderRow>(this.db, 'prd.production_order', order.id, {
      status: r.value,
      ...extra,
    });
    await this.audit.record({
      action: 'state_change',
      subjectType: ORDER_SUBJECT,
      subjectId: order.id,
      before: { status: order.status },
      after: { status: r.value, action },
    });
    return row;
  }

  // ======================================================================================
  // reads
  // ======================================================================================
  /** Production status board: PO x milestone (§4.6 (e)). */
  async board(q: z.infer<typeof S.OrderListQuery>) {
    const p: unknown[] = [];
    const where = [scopeSql(await this.access.scopeFilter('prd.view'), 'o.legal_entity_id', null, p)];
    if (q.status) where.push(`o.status = ANY($${p.push(q.status.split(','))}::text[])`);
    else where.push(`o.status <> 'cancelled'`);
    if (q.supplierId) where.push(`o.supplier_id = $${p.push(q.supplierId)}`);
    if (q.late)
      where.push(`EXISTS (SELECT 1 FROM prd.delay d WHERE d.po_id = o.po_id AND d.status = 'open')`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT o.*, (o.ex_factory_date + o.grace_days) AS late_after,
           (SELECT d.days_late FROM prd.delay d WHERE d.po_id = o.po_id AND d.status = 'open') AS days_late,
           (SELECT jsonb_agg(jsonb_build_object('code', t.code, 'name', t.name, 'seq', m.seq, 'status', m.status,
               'plannedDate', m.planned_date, 'forecastDate', m.forecast_date, 'actualDate', m.actual_date,
               'qtyCompleted', m.qty_completed) ORDER BY m.seq)
            FROM prd.order_milestone m JOIN prd.milestone_template t ON t.id = m.milestone_template_id
            WHERE m.po_id = o.po_id) AS milestones
         FROM prd.production_order o WHERE ${where.join(' AND ')}
         ORDER BY o.ex_factory_date NULLS LAST, o.po_no LIMIT $${p.length}`,
        p,
      ),
    );
  }

  private milestones(poId: string) {
    return this.db.query<MilestoneRow>(
      `SELECT m.*, t.code, t.name, t.offset_days_before_ex_factory, t.is_ex_factory, t.auto_complete_on
       FROM prd.order_milestone m JOIN prd.milestone_template t ON t.id = m.milestone_template_id
       WHERE m.po_id = $1 ORDER BY m.seq`,
      [poId],
    );
  }

  async milestonesForUser(poId: string) {
    await this.orderFor(poId, 'prd.view');
    return (await this.milestones(poId)).map((m) => toApi(m));
  }

  /** Tracking detail for one PO: milestones, progress history, the open delay and factory reports. */
  async detail(poId: string) {
    const order = await this.orderFor(poId, 'prd.view');
    const delay = await this.delays.openForPo(poId);
    return {
      ...toApi(order),
      lateAfter: order.ex_factory_date ? addDays(order.ex_factory_date, order.grace_days) : null,
      milestones: (await this.milestones(poId)).map((m) => toApi(m)),
      progressUpdates: await this.progressFor(poId),
      openDelay: delay ? toApi(delay) : null,
    };
  }

  private async progressFor(poId: string) {
    const rows = await this.db.query<{ id: string }>(
      `SELECT p.*, t.code AS milestone_code, t.name AS milestone_name, u.display_name AS entered_by_name
       FROM prd.progress_update p JOIN prd.milestone_template t ON t.id = p.milestone_template_id
       LEFT JOIN iam."user" u ON u.id = p.entered_by
       WHERE p.po_id = $1 ORDER BY p.report_date DESC, p.created_at DESC`,
      [poId],
    );
    const out = [];
    for (const r of rows)
      out.push({ ...toApi(r), attachments: await this.files.attachments(PROGRESS_SUBJECT, r.id) });
    return out;
  }

  async listProgress(q: z.infer<typeof S.ProgressQuery>) {
    if (q.poId) {
      await this.orderFor(q.poId, 'prd.view');
      return this.progressFor(q.poId);
    }
    const p: unknown[] = [];
    const scope = scopeSql(await this.access.scopeFilter('prd.view'), 'o.legal_entity_id', null, p);
    return toApiAll(
      await this.db.query(
        `SELECT p.*, o.po_no, t.code AS milestone_code, t.name AS milestone_name
         FROM prd.progress_update p JOIN prd.production_order o ON o.po_id = p.po_id
         JOIN prd.milestone_template t ON t.id = p.milestone_template_id
         WHERE ${scope} ORDER BY p.created_at DESC LIMIT 200`,
        p,
      ),
    );
  }

  // ======================================================================================
  // progress updates (DQ 4.5)
  // ======================================================================================
  /**
   * A progress update from a factory report. Updates the milestone (quantity, forecast or completion), the forecast or
   * actual ex-factory date, moves the PO into production, attaches the report and photos, then checks lateness
   * (AC-15). Quantities are cumulative as the factory reports them [ASM].
   */
  async addProgress(poId: string, v: S.ProgressIn, source: 'back_office' | 'field') {
    return this.db.tx(async () => {
      const order = await this.orderFor(poId, 'prd.progress.update', true);
      if (order.status === 'cancelled')
        throw AppError.rule('PRD_ORDER_CANCELLED', 'The purchase order was cancelled');
      const today = todayIst();
      if (v.reportDate > today) throw AppError.rule('PRD_DATE_IN_FUTURE', 'The report date is in the future');
      const ms = (await this.milestones(poId)).find(
        (m) => m.code === v.milestoneCode || m.milestone_template_id === v.milestoneTemplateId,
      );
      if (!ms)
        throw AppError.rule('PRD_MILESTONE_UNKNOWN', 'The milestone is not part of this order', {
          milestone: v.milestoneCode ?? v.milestoneTemplateId,
        });
      const actual = v.milestoneDone ? (v.actualDate ?? v.reportDate) : null;
      if (actual && actual > today)
        throw AppError.rule('PRD_DATE_IN_FUTURE', 'The actual date is in the future');
      if (ms.status === 'done' && v.milestoneDone)
        throw AppError.rule('PRD_MILESTONE_DONE', `Milestone ${ms.code} is already done`);

      const update = await insertRow<{ id: string }>(this.db, 'prd.progress_update', {
        poId,
        milestoneTemplateId: ms.milestone_template_id,
        reportDate: v.reportDate,
        qtyCompleted: v.qtyCompleted,
        milestoneDone: v.milestoneDone,
        actualDate: actual,
        forecastExFactoryDate: v.forecastExFactoryDate,
        remarks: v.remarks,
        enteredBy: RequestContext.userId(),
        source,
      });
      for (const fileId of v.reportFileIds)
        await this.files.attach({
          fileId,
          subjectType: PROGRESS_SUBJECT,
          subjectId: update.id,
          purpose: 'factory_report',
          sortOrder: 0,
        });
      for (const [i, fileId] of v.photoFileIds.entries())
        await this.files.attach({
          fileId,
          subjectType: PROGRESS_SUBJECT,
          subjectId: update.id,
          purpose: 'other',
          caption: 'Production photo',
          sortOrder: i + 1,
        });

      const msStatus = await this.updateMilestone(ms, {
        qty: v.qtyCompleted,
        actual,
        forecast: v.milestoneDone ? null : (v.forecastDate ?? null),
      });

      // Order header: production started, forecast or actual ex-factory.
      const patch: Record<string, unknown> = { lastUpdateOn: v.reportDate };
      let next = order;
      if (order.status === 'planned') next = await this.moveOrder(order, 'start');
      if (ms.is_ex_factory && actual) {
        patch.actualExFactoryDate = actual;
        patch.forecastExFactoryDate = actual;
        await this.moveOrder(next, 'ex_factory');
      } else if (v.forecastExFactoryDate) {
        patch.forecastExFactoryDate = v.forecastExFactoryDate;
        await this.db.query(
          `UPDATE prd.order_milestone m SET forecast_date = $2, updated_at = now(), row_version = m.row_version + 1
           FROM prd.milestone_template t WHERE t.id = m.milestone_template_id AND m.po_id = $1 AND t.is_ex_factory
             AND m.status <> 'done'`,
          [poId, v.forecastExFactoryDate],
        );
      }
      const fresh = await updateRow<OrderRow>(this.db, 'prd.production_order', order.id, patch);
      await this.pos.markInProduction(poId);

      await this.audit.record({
        action: 'create',
        subjectType: PROGRESS_SUBJECT,
        subjectId: update.id,
        after: { ...update, source },
      });
      await this.outbox.publish('prd.milestone.updated', ORDER_SUBJECT, order.id, {
        poId,
        poNo: order.po_no,
        progressUpdateId: update.id,
        milestoneCode: ms.code,
        status: msStatus,
        qtyCompleted: v.qtyCompleted,
        actualDate: actual,
        forecastExFactoryDate: fresh.forecast_ex_factory_date,
        actualExFactoryDate: fresh.actual_ex_factory_date,
      });

      const delay = await this.delays.evaluate(fresh);
      return {
        progressUpdate: toApi(update),
        milestone: toApi((await this.milestones(poId)).find((m) => m.id === ms.id)!),
        order: toApi(fresh),
        delay,
      };
    });
  }

  private async updateMilestone(
    ms: MilestoneRow,
    u: { qty: number; actual: string | null; forecast: string | null },
  ): Promise<MilestoneStatus> {
    let status = ms.status;
    if (u.actual) {
      const r = milestoneLifecycle.transition(ms.status, 'complete');
      if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
      status = r.value;
    } else if (milestoneLifecycle.can(ms.status, 'start')) status = 'in_progress';
    await updateRow(this.db, 'prd.order_milestone', ms.id, {
      qtyCompleted: Math.max(u.qty, ms.qty_completed),
      actualDate: u.actual ?? undefined,
      forecastDate: u.forecast ?? undefined,
      status,
    });
    if (status !== ms.status)
      await this.audit.record({
        action: 'state_change',
        subjectType: 'prd.order_milestone',
        subjectId: ms.id,
        before: { status: ms.status },
        after: { status },
      });
    return status;
  }

  /** QA final inspection passed (`qa.inspection.completed`): completes the milestone flagged for it. */
  async completeByEvent(poId: string, trigger: 'final_inspection_passed', date: string) {
    return this.db.tx(async () => {
      const order = await this.order(poId);
      if (!order || order.status === 'cancelled') return false;
      const ms = (await this.milestones(poId)).find((m) => m.auto_complete_on === trigger);
      if (!ms || ms.status === 'done') return false;
      const status = await this.updateMilestone(ms, { qty: ms.qty_completed, actual: date, forecast: null });
      if (order.status === 'planned') await this.moveOrder(order, 'start');
      await this.outbox.publish('prd.milestone.updated', ORDER_SUBJECT, order.id, {
        poId,
        poNo: order.po_no,
        milestoneCode: ms.code,
        status,
        actualDate: date,
        source: 'qa.inspection.completed',
      });
      return true;
    });
  }

  // ======================================================================================
  // job: overdue milestones
  // ======================================================================================
  /**
   * Daily: milestones past their planned date and not done are flagged `late`. The Production Coordinators get one
   * message per PO listing the newly flagged milestones [ASM: recipients].
   */
  async flagOverdue(today = todayIst()): Promise<{ flagged: number; orders: number }> {
    const due = await this.db.query<MilestoneRow & { po_no: string; legal_entity_id: string }>(
      `SELECT m.*, t.code, t.name, o.po_no, o.legal_entity_id FROM prd.order_milestone m
       JOIN prd.milestone_template t ON t.id = m.milestone_template_id
       JOIN prd.production_order o ON o.po_id = m.po_id
       WHERE m.status IN ('pending','in_progress') AND m.planned_date < $1::date
         AND o.status IN ('planned','in_production')
       ORDER BY m.po_id, m.seq LIMIT 2000`,
      [today],
    );
    const byPo = new Map<string, typeof due>();
    for (const m of due) byPo.set(m.po_id, [...(byPo.get(m.po_id) ?? []), m]);
    let flagged = 0;
    for (const [poId, list] of byPo) {
      await this.db.tx(async () => {
        const names: string[] = [];
        for (const m of list) {
          // Re-check under lock: a progress update may have landed since the scan.
          const cur = await lockRow<MilestoneRow>(this.db, 'prd.order_milestone', m.id, 'Milestone');
          if (!milestoneLifecycle.can(cur.status, 'flag_late')) continue;
          await updateRow(this.db, 'prd.order_milestone', m.id, {
            status: 'late',
            flaggedLateAt: new Date(),
          });
          await this.audit.record({
            action: 'state_change',
            subjectType: 'prd.order_milestone',
            subjectId: m.id,
            before: { status: cur.status },
            after: { status: 'late', plannedDate: m.planned_date },
          });
          names.push(`${m.name} (planned ${m.planned_date})`);
          flagged++;
        }
        if (names.length)
          await this.notifyCoordinators(poId, list[0]!.po_no, list[0]!.legal_entity_id, names);
      });
    }
    return { flagged, orders: byPo.size };
  }

  private async notifyCoordinators(poId: string, poNo: string, legalEntityId: string, names: string[]) {
    const users = await this.db.query<{ id: string; email: string }>(
      `SELECT DISTINCT u.id, u.email FROM iam.role_assignment ra
       JOIN iam.role r ON r.id = ra.role_id AND r.code = 'PRODUCTION_COORDINATOR'
       JOIN iam."user" u ON u.id = ra.user_id AND u.status = 'active'
       WHERE (ra.valid_to IS NULL OR ra.valid_to >= current_date)
         AND (ra.scope_type = 'global' OR (ra.scope_type = 'legal_entity' AND ra.scope_id = $1))`,
      [legalEntityId],
    );
    for (const u of users)
      await this.messaging.send({
        templateCode: 'PRD_MILESTONES_OVERDUE',
        channel: 'email',
        recipient: u.email,
        userId: u.id,
        variables: { poNo, count: names.length, milestones: names.join('; ') },
        relatedType: ORDER_SUBJECT,
        relatedId: poId,
      });
  }
}
