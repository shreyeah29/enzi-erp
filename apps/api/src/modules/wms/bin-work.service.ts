import { Inject, Injectable } from '@nestjs/common';
import { Decimal, uuidv7 } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { CountService, StockService } from '../inv/index.js';
import type * as S from './wms.schemas.js';

export interface PutawayTaskSeed {
  locationId: string;
  receiptLineId: string | null;
  skuId: string | null;
  materialId: string | null;
  fromBinId: string;
  fromStatus: 'quarantine' | 'available';
  suggestedBinId: string | null;
  qty: string;
}

interface TaskRow {
  id: string;
  task_no: string;
  location_id: string;
  sku_id: string | null;
  material_id: string | null;
  from_bin_id: string;
  from_status: 'quarantine' | 'available';
  qty: string;
  qty_put_away: string;
  status: 'open' | 'completed' | 'cancelled';
}

const TASK_SUBJECT = 'wms.putaway_task';
/** Putaway lands in storage bins only, never back in a working bin (§4.9 (b) "to pick or reserve bins"). */
const STORAGE_BIN_TYPES = ['pick', 'reserve', 'store_floor', 'store_backroom'];

/**
 * Bin-level work on the handheld (spec §4.9, AC-23): putaway tasks from quarantine to pick / reserve bins, ad hoc
 * bin-to-bin moves, and blind counts entered bin by bin into INV count plans. Stock moves only through INV.
 */
@Injectable()
export class BinWorkService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(CountService) private readonly counts: CountService,
  ) {}

  private async assertAt(perm: string, locationId: string) {
    const loc = await this.org.location(locationId);
    await this.access.assert(perm, { legalEntityId: loc.legalEntityId, locationId });
    return loc;
  }

  // =====================================================================================================
  // bins
  // =====================================================================================================
  async bins(q: z.infer<typeof S.BinQuery>) {
    const loc = await this.org.location(q.locationId);
    const target = { legalEntityId: loc.legalEntityId, locationId: loc.id };
    if (!(await this.access.can('wms.pick.view', target)))
      await this.access.assert('wms.receipt.view', target);
    if (q.code) return this.stock.bin(q.locationId, { code: q.code });
    return this.stock.listBins(q.locationId);
  }

  /** Stock in one bin (handheld "what is in this bin"). */
  async binContents(locationId: string, code: string) {
    await this.assertAt('wms.putaway.execute', locationId);
    const bin = await this.stock.bin(locationId, { code });
    const rows = (await this.stock.balances({ locationId, limit: 2000 })) as {
      binId: string;
      skuId: string | null;
      materialId: string | null;
      stockStatus: string;
      qtyOnHand: string;
      qtyReserved: string;
    }[];
    return {
      ...bin,
      items: rows
        .filter((r) => r.binId === bin.id)
        .map((r) => ({
          skuId: r.skuId,
          materialId: r.materialId,
          stockStatus: r.stockStatus,
          qtyOnHand: r.qtyOnHand,
          qtyReserved: r.qtyReserved,
        })),
    };
  }

  // =====================================================================================================
  // putaway tasks
  // =====================================================================================================
  /** Called by the receipt check: one task per released receipt line. */
  async createTask(t: PutawayTaskSeed) {
    const seq = await this.db.one<{ n: string }>(`SELECT nextval('wms.putaway_seq')::text AS n`);
    const row = await insertRow<TaskRow>(this.db, 'wms.putaway_task', {
      taskNo: `PUT-${seq!.n.padStart(6, '0')}`,
      ...t,
    });
    await this.audit.record({ action: 'create', subjectType: TASK_SUBJECT, subjectId: row.id, after: row });
    return toApi(row);
  }

  async tasks(q: z.infer<typeof S.PutawayListQuery>) {
    await this.assertAt('wms.putaway.execute', q.locationId);
    const p: unknown[] = [q.locationId, q.status];
    let mine = '';
    if (q.mine) mine = ` AND (t.assigned_to IS NULL OR t.assigned_to = $${p.push(RequestContext.userId())})`;
    p.push(q.limit);
    const rows = await this.db.query<TaskRow & { suggested_bin_id: string | null }>(
      `SELECT t.*, t.qty - t.qty_put_away AS qty_open FROM wms.putaway_task t
       WHERE t.location_id = $1 AND t.status = $2${mine} ORDER BY t.created_at LIMIT $${p.length}`,
      p,
    );
    const codes = new Map<string, string>();
    const code = async (binId: string | null) => {
      if (!binId) return null;
      if (!codes.has(binId)) codes.set(binId, (await this.stock.bin(q.locationId, { binId })).code);
      return codes.get(binId)!;
    };
    const out = [];
    for (const r of rows)
      out.push({
        ...toApi(r),
        fromBinCode: await code(r.from_bin_id),
        suggestedBinCode: await code(r.suggested_bin_id),
      });
    return out;
  }

  async assign(id: string, userId: string) {
    return this.db.tx(async () => {
      const t = await lockRow<TaskRow>(this.db, 'wms.putaway_task', id, 'Putaway task');
      await this.assertAt('wms.task.assign', t.location_id);
      const row = await updateRow(this.db, 'wms.putaway_task', id, { assignedTo: userId });
      await this.audit.record({
        action: 'update',
        subjectType: TASK_SUBJECT,
        subjectId: id,
        after: { assignedTo: userId },
      });
      return toApi(row);
    });
  }

  private async resolveItem(v: { barcode?: string; materialId?: string }) {
    if (v.materialId) return { skuId: null, materialId: v.materialId };
    if (!v.barcode) throw AppError.badRequest('WMS_SCAN_ITEM', 'Scan the item barcode');
    return { skuId: await this.stock.skuByBarcode(v.barcode), materialId: null };
  }

  private async storageBin(locationId: string, ref: { binId?: string; code?: string }) {
    const bin = await this.stock.bin(locationId, { binId: ref.binId, code: ref.code });
    if (!STORAGE_BIN_TYPES.includes(bin.binType))
      throw AppError.rule(
        'WMS_PUTAWAY_BIN_TYPE',
        `Bin ${bin.code} is a ${bin.binType} bin; put away into a pick or reserve bin`,
      );
    if (bin.status !== 'active') throw AppError.rule('WMS_BIN_BLOCKED', `Bin ${bin.code} is blocked`);
    return bin;
  }

  /**
   * Confirm a putaway by scanning the from bin, the item and the destination bin (AC-23). Quarantined stock is
   * released to `available` on the way (`qc_release`); already-available stock moves bin to bin (`putaway`).
   */
  async confirm(id: string, v: z.infer<typeof S.PutawayConfirmIn>) {
    return this.db.tx(async () => {
      const t = await lockRow<TaskRow>(this.db, 'wms.putaway_task', id, 'Putaway task');
      await this.assertAt('wms.putaway.execute', t.location_id);
      if (t.status !== 'open') throw AppError.conflict('WMS_TASK_CLOSED', `Putaway task is ${t.status}`);
      if (v.fromBinCode) {
        const from = await this.stock.bin(t.location_id, { code: v.fromBinCode });
        if (from.id !== t.from_bin_id)
          throw AppError.rule('WMS_WRONG_BIN', `Scanned bin ${from.code} is not the task's source bin`);
      }
      const item = await this.resolveItem(v);
      if (item.skuId !== t.sku_id || item.materialId !== t.material_id)
        throw AppError.rule('WMS_WRONG_ITEM', 'The scanned item is not the item of this task');
      if (!v.toBinId && !v.toBinCode) throw AppError.badRequest('WMS_SCAN_BIN', 'Scan the destination bin');
      const to = await this.storageBin(t.location_id, { binId: v.toBinId, code: v.toBinCode });
      const qty = Decimal.of(v.qty);
      const open = Decimal.of(t.qty).sub(t.qty_put_away);
      if (!qty.gt(0)) throw AppError.rule('WMS_QTY_POSITIVE', 'Quantity must be positive');
      if (qty.gt(open))
        throw AppError.rule('WMS_PUTAWAY_OVER', `Only ${open.toString()} left to put away on this task`);
      await this.stock.changeStatus({
        skuId: t.sku_id,
        materialId: t.material_id,
        locationId: t.location_id,
        binId: t.from_bin_id,
        toBinId: to.id,
        fromStatus: t.from_status,
        toStatus: 'available',
        qty,
        movementType: t.from_status === 'quarantine' ? 'qc_release' : 'putaway',
        sourceType: TASK_SUBJECT,
        sourceId: t.id,
      });
      await this.recordConfirmation(t.id, t.location_id, t, t.from_bin_id, to.id, qty);
      const done = qty.eq(open);
      const row = await updateRow(this.db, 'wms.putaway_task', id, {
        qtyPutAway: Decimal.of(t.qty_put_away).add(qty).toFixed(3),
        status: done ? 'completed' : undefined,
        completedBy: done ? RequestContext.userId() : undefined,
        completedAt: done ? new Date() : undefined,
      });
      if (done)
        await this.audit.record({
          action: 'state_change',
          subjectType: TASK_SUBJECT,
          subjectId: id,
          before: { status: 'open' },
          after: { status: 'completed' },
        });
      return { ...toApi(row), toBinId: to.id, toBinCode: to.code };
    });
  }

  private async recordConfirmation(
    taskId: string | null,
    locationId: string,
    item: { sku_id: string | null; material_id: string | null },
    fromBinId: string,
    toBinId: string,
    qty: Decimal,
  ) {
    await insertRow(
      this.db,
      'wms.putaway_confirmation',
      {
        putawayTaskId: taskId,
        locationId,
        skuId: item.sku_id,
        materialId: item.material_id,
        fromBinId,
        toBinId,
        qty: qty.toFixed(3),
        doneBy: RequestContext.userId(),
      },
      { standard: false },
    );
  }

  /** Ad hoc move of available stock between two scanned bins (replenishing a pick face, consolidating). */
  async binMove(v: z.infer<typeof S.BinMoveIn>) {
    await this.assertAt('wms.putaway.execute', v.locationId);
    return this.db.tx(async () => {
      const from = await this.stock.bin(v.locationId, { code: v.fromBinCode });
      const to = await this.storageBin(v.locationId, { code: v.toBinCode });
      if (from.id === to.id) throw AppError.rule('WMS_SAME_BIN', 'From and to bins must differ');
      const item = await this.resolveItem(v);
      const qty = Decimal.of(v.qty);
      if (!qty.gt(0)) throw AppError.rule('WMS_QTY_POSITIVE', 'Quantity must be positive');
      const moveId = uuidv7();
      const posted = await this.stock.changeStatus({
        skuId: item.skuId,
        materialId: item.materialId,
        locationId: v.locationId,
        binId: from.id,
        toBinId: to.id,
        fromStatus: 'available',
        toStatus: 'available',
        qty,
        movementType: 'putaway',
        sourceType: 'wms.bin_move',
        sourceId: moveId,
      });
      await this.recordConfirmation(
        null,
        v.locationId,
        { sku_id: item.skuId, material_id: item.materialId },
        from.id,
        to.id,
        qty,
      );
      return {
        id: moveId,
        fromBinCode: from.code,
        toBinCode: to.code,
        qty: qty.toString(),
        movements: posted,
      };
    });
  }

  // =====================================================================================================
  // counts by bin (INV owns count plans; the handheld counts one bin at a time)
  // =====================================================================================================
  private async planLocation(planId: string) {
    const p = (await this.counts.get(planId)) as unknown as { locationId: string; status: string };
    return p;
  }

  /** Blind lines of one bin in a running count. */
  async binCountLines(planId: string, binCode: string) {
    const p = await this.planLocation(planId);
    const bin = await this.stock.bin(p.locationId, { code: binCode });
    const lines = (await this.counts.lines(planId)) as unknown as { binId: string }[];
    return { planId, status: p.status, bin, lines: lines.filter((l) => l.binId === bin.id) };
  }

  /** Enter blind counts for one scanned bin. Items found in the bin that were not expected become new lines. */
  async countBin(planId: string, binCode: string, v: z.infer<typeof S.BinCountIn>) {
    const p = await this.planLocation(planId);
    const bin = await this.stock.bin(p.locationId, { code: binCode });
    await this.counts.enterCounts(planId, {
      lines: v.lines.map((l) => ({
        skuId: l.skuId,
        barcode: l.barcode,
        binId: bin.id,
        countedQty: l.countedQty,
      })),
    });
    return this.binCountLines(planId, binCode);
  }
}
