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
import type * as S from './inv.schemas.js';
import { StockService } from './stock.service.js';

type Status = 'requested' | 'approved' | 'posted' | 'rejected';
type Action = 'approve' | 'post' | 'reject';

export const AdjustmentMachine = new StateMachine<Status, Action>('Stock adjustment', {
  approve: { from: ['requested'], to: 'approved' },
  post: { from: ['approved'], to: 'posted' },
  reject: { from: ['requested'], to: 'rejected' },
});

interface AdjRow {
  id: string;
  adjustment_no: string;
  location_id: string;
  reason_code_id: string;
  approval_request_id: string | null;
  status: Status;
  requested_by: string;
}
interface AdjLine {
  id: string;
  item_type: 'sku' | 'material';
  sku_id: string | null;
  material_id: string | null;
  bin_id: string | null;
  stock_status: 'available' | 'quarantine' | 'damaged';
  qty_delta: string;
  unit_cost: string | null;
}

/** Cut-over opening stock (spec §15, migration 0031): valued at the unit cost on each line. */
export const OPENING_STOCK_REASON = 'OPENING_STOCK';

const SUBJECT = 'inv.adjustment';

/**
 * Stock adjustments (spec §4.8, §6.12, AC-24, DQ 6.8). Store and warehouse users only *request*; the request goes
 * straight to STOCK_ADJUSTMENT approval by the HO Inventory Controller, and the approval posts it. The requester can
 * never approve (maker-checker, §11.4).
 */
@Injectable()
export class AdjustmentService implements OnModuleInit {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(StockService) private readonly stock: StockService,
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

  async list(q: z.infer<typeof S.AdjustmentListQuery>) {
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
    where.push(scopeSql(await this.access.scopeFilter('inv.adjustment.view'), null, 'location_id', params));
    params.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT * FROM inv.adjustment WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT $${params.length}`,
        params,
      ),
    );
  }

  async get(id: string) {
    const a = await this.db.one<AdjRow>(`SELECT * FROM inv.adjustment WHERE id = $1`, [id]);
    if (!a) throw AppError.notFound('Adjustment', id);
    await this.assertAt('inv.adjustment.view', a.location_id);
    const lines = await this.db.query(
      `SELECT * FROM inv.adjustment_line WHERE adjustment_id = $1 ORDER BY line_no`,
      [id],
    );
    return {
      ...toApi(a),
      lines: toApiAll(lines),
      allowedActions: AdjustmentMachine.allowedActions(a.status),
    };
  }

  /** Create and submit (status `requested` = submitted for HO approval) [ASM: create and submit in one step]. */
  async request(v: S.AdjustmentIn) {
    const loc = await this.assertAt('inv.adjustment.request', v.locationId);
    this.assertUnitCosts(v);
    return this.db.tx(async () => {
      const reasonCodeId = await this.org.assertReason('adjustment', v.reasonCode, v.note);
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('inv.adjustment_seq')::text AS n`);
      const a = await insertRow<AdjRow>(this.db, 'inv.adjustment', {
        adjustmentNo: `ADJ-${seq!.n.padStart(6, '0')}`,
        locationId: loc.id,
        reasonCodeId,
        note: v.note,
        requestedBy: RequestContext.userId(),
      });
      let n = 0;
      for (const l of v.lines) {
        if (l.binId) {
          const b = await this.db.one<{ location_id: string }>(
            `SELECT location_id FROM inv.storage_bin WHERE id = $1`,
            [l.binId],
          );
          if (b?.location_id !== loc.id)
            throw AppError.rule('INV_BIN_LOCATION', 'The bin does not belong to the location', {
              binId: l.binId,
            });
        }
        await insertRow(this.db, 'inv.adjustment_line', {
          adjustmentId: a.id,
          lineNo: ++n,
          itemType: l.skuId ? 'sku' : 'material',
          skuId: l.skuId,
          materialId: l.materialId,
          binId: l.binId,
          stockStatus: l.stockStatus,
          qtyDelta: l.qtyDelta,
          unitCost: l.unitCost,
          note: l.note,
        });
      }
      const req = await this.approvals.request({
        policyCode: 'STOCK_ADJUSTMENT',
        subjectType: SUBJECT,
        subjectId: a.id,
        snapshot: { adjustmentNo: a.adjustment_no, reasonCode: v.reasonCode, lines: v.lines },
        legalEntityId: loc.legalEntityId,
        locationId: loc.id,
      });
      await updateRow(this.db, 'inv.adjustment', a.id, { approvalRequestId: req.id });
      await this.audit.record({
        action: 'create',
        subjectType: SUBJECT,
        subjectId: a.id,
        after: { ...a, lines: v.lines },
      });
      return this.get(a.id);
    });
  }

  /**
   * Opening stock at cut-over is a valued gain: every line adds stock and carries the unit cost it is loaded at, which
   * re-weights the average cost like a receipt. Any other reason posts at the current average, so no unit cost.
   */
  private assertUnitCosts(v: S.AdjustmentIn) {
    const opening = v.reasonCode === OPENING_STOCK_REASON;
    v.lines.forEach((l, i) => {
      if (opening && (l.unitCost === undefined || !Decimal.of(l.qtyDelta).gt(0)))
        throw AppError.rule(
          'INV_OPENING_STOCK_LINE',
          'Opening stock lines add stock (qtyDelta > 0) and carry a unit cost',
          { line: i + 1 },
        );
      if (!opening && l.unitCost !== undefined)
        throw AppError.rule(
          'INV_UNIT_COST_NOT_ALLOWED',
          `A unit cost is allowed only on ${OPENING_STOCK_REASON} adjustments; others post at the average cost`,
          { line: i + 1 },
        );
    });
  }

  /** HO approval (convenience over the approvals inbox). The approval posts the adjustment. */
  async approve(id: string, comment?: string) {
    const a = await this.db.one<AdjRow>(`SELECT * FROM inv.adjustment WHERE id = $1`, [id]);
    if (!a) throw AppError.notFound('Adjustment', id);
    await this.assertAt('inv.adjustment.approve', a.location_id);
    if (a.status !== 'requested' || !a.approval_request_id)
      throw AppError.conflict('INV_ADJUSTMENT_NOT_PENDING', `Adjustment is ${a.status}`);
    await this.approvals.decide(a.approval_request_id, 'approve', comment);
    return this.get(id);
  }

  async reject(id: string, comment: string) {
    const a = await this.db.one<AdjRow>(`SELECT * FROM inv.adjustment WHERE id = $1`, [id]);
    if (!a) throw AppError.notFound('Adjustment', id);
    await this.assertAt('inv.adjustment.approve', a.location_id);
    if (a.status !== 'requested' || !a.approval_request_id)
      throw AppError.conflict('INV_ADJUSTMENT_NOT_PENDING', `Adjustment is ${a.status}`);
    await this.approvals.decide(a.approval_request_id, 'reject', comment);
    return this.get(id);
  }

  /** Post an approved adjustment (HO only). Normally the approval already posted it; this is the retry path. */
  async post(id: string) {
    return this.db.tx(async () => {
      const a = await lockRow<AdjRow>(this.db, 'inv.adjustment', id, 'Adjustment');
      await this.assertAt('inv.adjustment.approve', a.location_id);
      await this.postInternal(a);
      return this.get(id);
    });
  }

  private async transition(a: AdjRow, action: Action, extra: Record<string, unknown> = {}) {
    const r = AdjustmentMachine.transition(a.status, action);
    if (!r.ok) throw AppError.conflict(r.code, r.message, r.details);
    const row = await updateRow<AdjRow>(this.db, 'inv.adjustment', a.id, { status: r.value, ...extra });
    await this.audit.record({
      action: action === 'reject' ? 'reject' : action === 'approve' ? 'approve' : 'state_change',
      subjectType: SUBJECT,
      subjectId: a.id,
      before: { status: a.status },
      after: { status: r.value },
    });
    return row;
  }

  private async onApproved(o: ApprovalOutcome) {
    const a = await lockRow<AdjRow>(this.db, 'inv.adjustment', o.subjectId, 'Adjustment');
    const approved = await this.transition(a, 'approve', { approvedBy: o.decidedBy, approvedAt: new Date() });
    await this.postInternal(approved);
  }

  private async onRejected(o: ApprovalOutcome) {
    const a = await lockRow<AdjRow>(this.db, 'inv.adjustment', o.subjectId, 'Adjustment');
    await this.transition(a, 'reject');
  }

  private async postInternal(a: AdjRow) {
    const lines = await this.db.query<AdjLine>(
      `SELECT * FROM inv.adjustment_line WHERE adjustment_id = $1 ORDER BY line_no`,
      [a.id],
    );
    const posted = await this.stock.postMovements(
      lines.map((l) => ({
        movementType: Decimal.of(l.qty_delta).gt(0)
          ? ('adjustment_gain' as const)
          : ('adjustment_loss' as const),
        skuId: l.sku_id,
        materialId: l.material_id,
        locationId: a.location_id,
        binId: l.bin_id,
        stockStatus: l.stock_status,
        qty: l.qty_delta,
        unitCost: l.unit_cost,
        sourceType: SUBJECT,
        sourceId: a.id,
        sourceLineId: l.id,
        reasonCodeId: a.reason_code_id,
      })),
    );
    await this.transition(a, 'post', { postedAt: new Date() });
    await this.outbox.publish('inv.adjustment.posted', SUBJECT, a.id, {
      adjustmentNo: a.adjustment_no,
      locationId: a.location_id,
      reasonCodeId: a.reason_code_id,
      lines: posted.map((m) => ({
        skuId: m.skuId,
        materialId: m.materialId,
        stockStatus: m.stockStatus,
        qty: m.qty,
        value: m.value,
      })),
      value: Decimal.sum(posted.map((m) => m.value)).toFixed(4),
      currency: posted[0]?.currency ?? null,
    });
  }
}
