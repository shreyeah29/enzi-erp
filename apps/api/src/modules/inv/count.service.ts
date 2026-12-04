import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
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
import { type ApprovalOutcome, ApprovalService } from '../../platform/wf/approval.service.js';
import { ExceptionService } from '../ctl/index.js';
import type * as S from './inv.schemas.js';
import { StockService } from './stock.service.js';

type Status = 'planned' | 'in_progress' | 'counted' | 'reviewed' | 'posted' | 'cancelled';
type Action = 'start' | 'submit' | 'recount' | 'review' | 'post' | 'cancel';

/** Count lifecycle (spec §6.12). */
export const CountMachine = new StateMachine<Status, Action>('Count plan', {
  start: { from: ['planned'], to: 'in_progress' },
  submit: { from: ['in_progress'], to: 'counted' },
  recount: { from: ['counted'], to: 'in_progress' },
  review: { from: ['counted'], to: 'reviewed' },
  post: { from: ['reviewed'], to: 'posted' },
  cancel: { from: ['planned', 'in_progress', 'counted', 'reviewed'], to: 'cancelled' },
});

interface PlanRow {
  id: string;
  count_no: string;
  location_id: string;
  count_type: string;
  scope_json: { categoryIds?: string[]; binIds?: string[] };
  snapshot_movement_no: string | null;
  status: Status;
  approval_request_id: string | null;
  row_version: number;
}
interface LineRow {
  id: string;
  sku_id: string;
  bin_id: string;
  snapshot_qty: number;
  counted_qty: number | null;
  movements_since_snapshot: number;
  variance: number | null;
  unit_cost: string | null;
  counted_by: string | null;
}

const SUBJECT = 'inv.count_plan';

/**
 * Stock counts (spec §4.8, §6.12, AC-25): weekly section counts and quarterly full counts. Start freezes a ledger
 * snapshot (sales continue); counters enter blind counts; variance = counted − (snapshot + movements since);
 * HO reviews; posting needs COUNT_VARIANCE_POST approval and the approver may not be a counter (§11.4).
 */
@Injectable()
export class CountService implements OnModuleInit {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(ExceptionService) private readonly exceptions: ExceptionService,
  ) {}

  onModuleInit() {
    this.approvals.registerHandler(SUBJECT, {
      onApproved: (o) => this.onApproved(o),
      onRejected: (o) => this.onRejected(o),
    });
  }

  private async assertAt(perm: string, locationId: string) {
    const loc = await this.org.location(locationId);
    await this.access.assert(perm, { legalEntityId: loc.legalEntityId, locationId });
    return loc;
  }

  private async move(p: PlanRow, action: Action, extra: Record<string, unknown> = {}) {
    const r = CountMachine.transition(p.status, action);
    if (!r.ok) throw AppError.conflict(r.code, r.message, r.details);
    const row = await updateRow<PlanRow>(this.db, 'inv.count_plan', p.id, { status: r.value, ...extra });
    await this.audit.record({
      action: 'state_change',
      subjectType: SUBJECT,
      subjectId: p.id,
      before: { status: p.status },
      after: { status: r.value, action },
    });
    return row;
  }

  async list(q: z.infer<typeof S.CountListQuery>) {
    const params: unknown[] = [];
    const where: string[] = [];
    if (q.status) {
      params.push(q.status);
      where.push(`status = $${params.length}`);
    }
    if (q.locationId) {
      params.push(q.locationId);
      where.push(`location_id = $${params.length}`);
    }
    where.push(scopeSql(await this.access.scopeFilter('inv.count.view'), null, 'location_id', params));
    params.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT * FROM inv.count_plan WHERE ${where.join(' AND ')} ORDER BY scheduled_on DESC, created_at DESC LIMIT $${params.length}`,
        params,
      ),
    );
  }

  async get(id: string) {
    const p = await this.db.one<PlanRow>(`SELECT * FROM inv.count_plan WHERE id = $1`, [id]);
    if (!p) throw AppError.notFound('Count plan', id);
    await this.assertAt('inv.count.view', p.location_id);
    const summary = await this.db.one(
      `SELECT count(*)::int AS lines, count(counted_qty)::int AS counted, count(*) FILTER (WHERE variance <> 0)::int AS with_variance,
         coalesce(sum(variance), 0)::int AS net_variance,
         coalesce(round(sum(variance * coalesce(unit_cost, 0)), 4), 0)::text AS variance_value
       FROM inv.count_line WHERE plan_id = $1`,
      [id],
    );
    return { ...toApi(p), summary: toApi(summary!), allowedActions: CountMachine.allowedActions(p.status) };
  }

  /**
   * Lines for counters are blind: snapshot, movements and variance are hidden unless the caller may review
   * (§4.8 "blind count").
   */
  async lines(id: string) {
    const p = await this.db.one<PlanRow>(`SELECT * FROM inv.count_plan WHERE id = $1`, [id]);
    if (!p) throw AppError.notFound('Count plan', id);
    const loc = await this.assertAt('inv.count.view', p.location_id);
    const reviewer = await this.access.can('inv.count.review', {
      legalEntityId: loc.legalEntityId,
      locationId: loc.id,
    });
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT l.*, b.code AS bin_code FROM inv.count_line l JOIN inv.storage_bin b ON b.id = l.bin_id
       WHERE l.plan_id = $1 ORDER BY b.code, l.created_at`,
      [id],
    );
    return toApiAll(
      rows.map((r) => {
        if (reviewer) return r;
        const { snapshot_qty: _a, movements_since_snapshot: _b, variance: _c, unit_cost: _d, ...blind } = r;
        return blind;
      }),
    );
  }

  async create(v: z.infer<typeof S.CountPlanIn>) {
    await this.assertAt('inv.count.plan', v.locationId);
    return this.db.tx(async () => {
      for (const binId of v.scope.binIds ?? []) {
        const b = await this.db.one<{ location_id: string }>(
          `SELECT location_id FROM inv.storage_bin WHERE id = $1`,
          [binId],
        );
        if (b?.location_id !== v.locationId)
          throw AppError.rule('INV_BIN_LOCATION', 'A scoped bin does not belong to the location', { binId });
      }
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('inv.count_seq')::text AS n`);
      const row = await insertRow<PlanRow>(this.db, 'inv.count_plan', {
        countNo: `CNT-${seq!.n.padStart(6, '0')}`,
        locationId: v.locationId,
        countType: v.countType,
        scopeJson: v.scope,
        scheduledOn: v.scheduledOn,
      });
      await this.audit.record({ action: 'create', subjectType: SUBJECT, subjectId: row.id, after: row });
      return this.get(row.id);
    });
  }

  /** Start: freeze the ledger position and snapshot every in-scope available balance as a count line. */
  async start(id: string) {
    return this.db.tx(async () => {
      const p = await lockRow<PlanRow>(this.db, 'inv.count_plan', id, 'Count plan');
      await this.assertAt('inv.count.plan', p.location_id);
      // Serialise with postings at this location so the snapshot and the ledger position agree.
      await this.db.query(`LOCK TABLE inv.stock_balance IN SHARE ROW EXCLUSIVE MODE`);
      const position = await this.stock.ledgerPosition();
      const balances = await this.db.query<{ sku_id: string; bin_id: string; qty: string }>(
        `SELECT sku_id, bin_id, sum(qty_on_hand)::text AS qty FROM inv.stock_balance
         WHERE location_id = $1 AND stock_status = 'available' AND sku_id IS NOT NULL AND qty_on_hand <> 0
         GROUP BY sku_id, bin_id`,
        [p.location_id],
      );
      let inScope = balances;
      const binIds = p.scope_json.binIds ?? [];
      if (binIds.length) inScope = inScope.filter((b) => binIds.includes(b.bin_id));
      const catIds = p.scope_json.categoryIds ?? [];
      if (catIds.length && inScope.length) {
        const cats = await this.stock.categoryTree(catIds);
        const info = await this.stock.skuInfo([...new Set(inScope.map((b) => b.sku_id))]);
        const ok = new Set(info.filter((i) => cats.has(i.categoryId)).map((i) => i.id));
        inScope = inScope.filter((b) => ok.has(b.sku_id));
      }
      const le = (await this.org.location(p.location_id)).legalEntityId;
      for (const b of inScope)
        await insertRow(this.db, 'inv.count_line', {
          planId: id,
          skuId: b.sku_id,
          binId: b.bin_id,
          snapshotQty: Math.trunc(Number(b.qty)),
          unitCost: await this.stock.avgCost({ skuId: b.sku_id }, le),
        });
      await this.move(p, 'start', { snapshotMovementNo: position, startedAt: new Date() });
      return this.get(id);
    });
  }

  /** Enter blind counts (handheld). Unknown SKU / bin pairs found during the count become new lines (snapshot 0). */
  async enterCounts(id: string, v: z.infer<typeof S.CountEntryIn>) {
    return this.db.tx(async () => {
      const p = await lockRow<PlanRow>(this.db, 'inv.count_plan', id, 'Count plan');
      await this.assertAt('inv.count.enter', p.location_id);
      if (p.status !== 'in_progress')
        throw AppError.conflict('INV_COUNT_NOT_IN_PROGRESS', `Count plan is ${p.status}`);
      await this.applyEntries(p, v.lines);
      return this.get(id);
    });
  }

  private async applyEntries(p: PlanRow, entries: z.infer<typeof S.CountEntryIn>['lines']) {
    const me = RequestContext.userId();
    for (const e of entries) {
      let line: LineRow | undefined;
      if (e.lineId) {
        line = await this.db.one<LineRow>(
          `SELECT * FROM inv.count_line WHERE id = $1 AND plan_id = $2 FOR UPDATE`,
          [e.lineId, p.id],
        );
        if (!line) throw AppError.notFound('Count line', e.lineId);
      } else {
        const skuId = e.skuId ?? (await this.stock.skuByBarcode(e.barcode!));
        const binId = e.binId ?? (await this.stock.defaultBin(p.location_id));
        const bin = await this.db.one<{ location_id: string }>(
          `SELECT location_id FROM inv.storage_bin WHERE id = $1`,
          [binId],
        );
        if (bin?.location_id !== p.location_id)
          throw AppError.rule('INV_BIN_LOCATION', 'The bin does not belong to the count location', { binId });
        line = await this.db.one<LineRow>(
          `SELECT * FROM inv.count_line WHERE plan_id = $1 AND sku_id = $2 AND bin_id = $3 FOR UPDATE`,
          [p.id, skuId, binId],
        );
        if (!line) {
          const le = (await this.org.location(p.location_id)).legalEntityId;
          line = await insertRow<LineRow>(this.db, 'inv.count_line', {
            planId: p.id,
            skuId,
            binId,
            snapshotQty: 0,
            unitCost: await this.stock.avgCost({ skuId }, le),
          });
        }
      }
      await updateRow(this.db, 'inv.count_line', line.id, {
        countedQty: e.countedQty,
        countedBy: me,
        countedAt: new Date(),
        recountRequested: false,
      });
    }
  }

  private async refreshSince(p: PlanRow) {
    const lines = await this.db.query<LineRow>(`SELECT * FROM inv.count_line WHERE plan_id = $1 FOR UPDATE`, [
      p.id,
    ]);
    for (const l of lines) {
      const since = await this.stock.movementsSince(
        l.sku_id,
        p.location_id,
        l.bin_id,
        p.snapshot_movement_no ?? '0',
      );
      if (since !== l.movements_since_snapshot)
        await this.db.query(`UPDATE inv.count_line SET movements_since_snapshot = $2 WHERE id = $1`, [
          l.id,
          since,
        ]);
    }
    return this.db.query<LineRow>(`SELECT * FROM inv.count_line WHERE plan_id = $1 ORDER BY created_at`, [
      p.id,
    ]);
  }

  /** Finish counting: every line must have a count. Computes movements since the snapshot and the variance. */
  async submitCounts(id: string, v: z.infer<typeof S.SubmitCountsIn>) {
    return this.db.tx(async () => {
      const p = await lockRow<PlanRow>(this.db, 'inv.count_plan', id, 'Count plan');
      await this.assertAt('inv.count.enter', p.location_id);
      if (p.status !== 'in_progress')
        throw AppError.conflict('INV_COUNT_NOT_IN_PROGRESS', `Count plan is ${p.status}`);
      await this.applyEntries(p, v.lines);
      const missing = await this.db.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM inv.count_line WHERE plan_id = $1 AND counted_qty IS NULL`,
        [id],
      );
      if (missing!.n > 0)
        throw AppError.rule('INV_COUNT_INCOMPLETE', `${missing!.n} line(s) have no count yet`, {
          missing: missing!.n,
        });
      await this.refreshSince(p);
      await this.move(p, 'submit', { countedAt: new Date() });
      return this.get(id);
    });
  }

  /** HO sends lines back for a recount (§6.12 "counted → in_progress"). */
  async requestRecount(id: string, v: z.infer<typeof S.RecountIn>) {
    return this.db.tx(async () => {
      const p = await lockRow<PlanRow>(this.db, 'inv.count_plan', id, 'Count plan');
      await this.assertAt('inv.count.review', p.location_id);
      const n = await this.db.query(
        `UPDATE inv.count_line SET recount_requested = true, counted_qty = NULL, counted_by = NULL, counted_at = NULL,
           updated_at = now(), row_version = row_version + 1
         WHERE plan_id = $1 AND id = ANY($2::uuid[]) RETURNING id`,
        [id, v.lineIds],
      );
      if (n.length !== v.lineIds.length) throw AppError.notFound('Count line');
      await this.move(p, 'recount');
      return this.get(id);
    });
  }

  /**
   * HO variance review (§6.12). Differences whose value reaches the configured threshold raise one
   * `stock_difference` exception for the count (AC-25).
   */
  async review(id: string, v: z.infer<typeof S.ReviewIn>) {
    return this.db.tx(async () => {
      const p = await lockRow<PlanRow>(this.db, 'inv.count_plan', id, 'Count plan');
      const loc = await this.assertAt('inv.count.review', p.location_id);
      const lines = await this.refreshSince(p);
      const threshold = await this.stock.setting('count_variance_exception_value', 0);
      const flagged = lines
        .filter((l) => (l.variance ?? 0) !== 0)
        .map((l) => ({
          lineId: l.id,
          skuId: l.sku_id,
          binId: l.bin_id,
          variance: l.variance!,
          value: Decimal.of(l.variance!)
            .mul(l.unit_cost ?? '0')
            .round(4),
        }))
        .filter((l) => l.value.abs().gte(threshold));
      await this.move(p, 'review', {
        reviewedBy: RequestContext.userId(),
        reviewedAt: new Date(),
        reviewNote: v.note,
      });
      if (flagged.length)
        await this.exceptions.raise({
          exceptionType: 'stock_difference',
          sourceType: SUBJECT,
          sourceId: id,
          title: `Count ${p.count_no} at ${loc.code}: ${flagged.length} line(s) with differences`,
          locationId: loc.id,
          legalEntityId: loc.legalEntityId,
          data: {
            countNo: p.count_no,
            lines: flagged.map((f) => ({ ...f, value: f.value.toFixed(4) })),
          },
        });
      return this.get(id);
    });
  }

  /**
   * Submit the reviewed variances for posting. Needs COUNT_VARIANCE_POST approval by HO; the requester and every
   * counter of the plan are excluded deciders (§11.4 "counter ↔ poster"). A count without variances posts at once.
   */
  async post(id: string) {
    return this.db.tx(async () => {
      const p = await lockRow<PlanRow>(this.db, 'inv.count_plan', id, 'Count plan');
      const loc = await this.assertAt('inv.count.post', p.location_id);
      if (!CountMachine.can(p.status, 'post'))
        throw AppError.conflict('INVALID_STATE_TRANSITION', `Count plan is ${p.status}`);
      if (p.approval_request_id) {
        const pending = await this.approvals.latestFor(SUBJECT, id);
        if (pending?.status === 'pending')
          throw AppError.conflict('INV_COUNT_POST_PENDING', 'Posting is already waiting for approval');
      }
      const lines = await this.refreshSince(p);
      const varied = lines.filter((l) => (l.variance ?? 0) !== 0);
      if (!varied.length) {
        await this.postVariances(p);
        return this.get(id);
      }
      const counters = [...new Set(lines.flatMap((l) => (l.counted_by ? [l.counted_by] : [])))];
      const me = RequestContext.userId();
      if (me && counters.includes(me))
        throw AppError.forbidden(
          'INV_COUNT_SOD',
          'A counter of this count cannot submit its variances for posting',
        );
      const req = await this.approvals.request({
        policyCode: 'COUNT_VARIANCE_POST',
        subjectType: SUBJECT,
        subjectId: id,
        snapshot: {
          countNo: p.count_no,
          lines: varied.map((l) => ({
            lineId: l.id,
            skuId: l.sku_id,
            binId: l.bin_id,
            variance: l.variance,
          })),
        },
        legalEntityId: loc.legalEntityId,
        locationId: loc.id,
        excludedDeciders: counters,
      });
      await updateRow(this.db, 'inv.count_plan', id, { approvalRequestId: req.id });
      return { ...(await this.get(id)), approvalRequestId: req.id, approvalStatus: req.status };
    });
  }

  private async onApproved(o: ApprovalOutcome) {
    const p = await lockRow<PlanRow>(this.db, 'inv.count_plan', o.subjectId, 'Count plan');
    await this.postVariances(p);
  }

  private async onRejected(o: ApprovalOutcome) {
    const p = await lockRow<PlanRow>(this.db, 'inv.count_plan', o.subjectId, 'Count plan');
    await updateRow(this.db, 'inv.count_plan', p.id, { approvalRequestId: null });
    await this.audit.record({
      action: 'reject',
      subjectType: SUBJECT,
      subjectId: p.id,
      after: { approvalRequestId: o.requestId, comment: o.comment },
    });
  }

  /** count_variance movements bring each line to its counted quantity (variance recomputed at posting time). */
  private async postVariances(p: PlanRow) {
    const lines = await this.refreshSince(p);
    const reasonCodeId = await this.org.assertReason('count_variance', 'COUNT');
    const moves = lines
      .filter((l) => (l.variance ?? 0) !== 0)
      .map((l) => ({
        movementType: 'count_variance' as const,
        skuId: l.sku_id,
        locationId: p.location_id,
        binId: l.bin_id,
        stockStatus: 'available' as const,
        qty: l.variance!,
        sourceType: SUBJECT,
        sourceId: p.id,
        sourceLineId: l.id,
        reasonCodeId,
      }));
    const posted = await this.stock.postMovements(moves);
    await this.move(p, 'post', { postedAt: new Date() });
    await this.outbox.publish('inv.count.posted', SUBJECT, p.id, {
      countNo: p.count_no,
      locationId: p.location_id,
      lines: posted.map((m) => ({ skuId: m.skuId, binId: m.binId, qty: m.qty, value: m.value })),
      value: Decimal.sum(posted.map((m) => m.value)).toFixed(4),
      currency: posted[0]?.currency ?? null,
    });
  }

  async cancel(id: string) {
    return this.db.tx(async () => {
      const p = await lockRow<PlanRow>(this.db, 'inv.count_plan', id, 'Count plan');
      await this.assertAt('inv.count.plan', p.location_id);
      await this.approvals.cancelPendingFor(SUBJECT, id);
      await this.move(p, 'cancel');
      return this.get(id);
    });
  }
}
