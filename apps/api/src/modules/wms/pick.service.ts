import { Inject, Injectable } from '@nestjs/common';
import { StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { StockService, TransferService } from '../inv/index.js';
import { THREE_PL_PORT, type ThreePlPort } from './three-pl.port.js';
import type * as S from './wms.schemas.js';

type Status = 'open' | 'in_progress' | 'completed' | 'cancelled';
type Action = 'start' | 'complete' | 'cancel';

/** Pick list lifecycle (spec §5.12). */
export const PickListMachine = new StateMachine<Status, Action>('Pick list', {
  start: { from: ['open'], to: 'in_progress' },
  complete: { from: ['open', 'in_progress'], to: 'completed' },
  cancel: { from: ['open'], to: 'cancelled' },
});

export interface PickListRow {
  id: string;
  pick_list_no: string;
  location_id: string;
  purpose: 'online' | 'transfer';
  source_type: string | null;
  source_id: string | null;
  assigned_to: string | null;
  status: Status;
}
export interface PickTaskRow {
  id: string;
  pick_list_id: string;
  seq: number;
  source_type: string;
  source_id: string;
  source_line_id: string;
  reservation_id: string;
  sku_id: string;
  bin_id: string;
  qty_to_pick: number;
  qty_picked: number;
  status: 'open' | 'picked' | 'short' | 'cancelled';
}

export const PICK_SUBJECT = 'wms.pick_list';
export const TRANSFER_SOURCE = 'inv.transfer_order';
export const FULFILMENT_SOURCE = 'oms.fulfilment';

interface TaskSeed {
  sourceType: string;
  sourceId: string;
  sourceLineId: string;
  reservationId: string;
  skuId: string;
  binId: string;
  qty: number;
}

/**
 * Picking (spec §4.9, §6.6 W6). A pick list holds generic pick tasks, each pointing at its source document line
 * (a transfer line or an online order line) and the INV reservation that holds the stock. Tasks send the picker to
 * the bins the reservation allocated; a pick must scan that bin and the SKU barcode and may not exceed the task.
 */
@Injectable()
export class PickService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(TransferService) private readonly transfers: TransferService,
    @Inject(THREE_PL_PORT) private readonly tpl: ThreePlPort,
  ) {}

  private async assertAt(perm: string, locationId: string) {
    const loc = await this.org.location(locationId);
    await this.access.assert(perm, { legalEntityId: loc.legalEntityId, locationId });
    return loc;
  }

  // =====================================================================================================
  // reads
  // =====================================================================================================
  async list(q: z.infer<typeof S.PickListQuery>) {
    const p: unknown[] = [];
    const where = [scopeSql(await this.access.scopeFilter('wms.pick.view'), null, 'pl.location_id', p)];
    if (q.locationId) where.push(`pl.location_id = $${p.push(q.locationId)}`);
    if (q.status) where.push(`pl.status = ANY($${p.push(q.status.split(','))}::text[])`);
    if (q.purpose) where.push(`pl.purpose = $${p.push(q.purpose)}`);
    if (q.mine) where.push(`pl.assigned_to = $${p.push(RequestContext.userId())}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT pl.*, (SELECT count(*)::int FROM wms.pick_task t WHERE t.pick_list_id = pl.id) AS task_count,
           (SELECT coalesce(sum(t.qty_to_pick), 0)::int FROM wms.pick_task t WHERE t.pick_list_id = pl.id) AS qty_to_pick,
           (SELECT coalesce(sum(t.qty_picked), 0)::int FROM wms.pick_task t WHERE t.pick_list_id = pl.id) AS qty_picked
         FROM wms.pick_list pl WHERE ${where.join(' AND ')} ORDER BY pl.created_at DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }

  async get(id: string) {
    const pl = await this.db.one<PickListRow>(`SELECT * FROM wms.pick_list WHERE id = $1`, [id]);
    if (!pl) throw AppError.notFound('Pick list', id);
    await this.assertAt('wms.pick.view', pl.location_id);
    const tasks = await this.tasksOf(id);
    const codes = new Map(
      (await this.stock.skuInfo([...new Set(tasks.map((t) => t.sku_id))])).map((s) => [s.id, s.skuCode]),
    );
    const bins = new Map<string, string>();
    for (const b of new Set(tasks.map((t) => t.bin_id)))
      bins.set(b, (await this.stock.bin(pl.location_id, { binId: b })).code);
    return {
      ...toApi(pl),
      // Walk order: by bin code, so the picker moves through the aisles once.
      tasks: tasks
        .map((t) => ({
          ...toApi<{ seq: number }>(t),
          skuCode: codes.get(t.sku_id) ?? null,
          binCode: bins.get(t.bin_id) ?? null,
        }))
        .sort((a, b) => (a.binCode ?? '').localeCompare(b.binCode ?? '') || a.seq - b.seq),
      allowedActions: PickListMachine.allowedActions(pl.status),
    };
  }

  tasksOf(pickListId: string, lock = false) {
    return this.db.query<PickTaskRow>(
      `SELECT * FROM wms.pick_task WHERE pick_list_id = $1 ORDER BY seq ${lock ? 'FOR UPDATE' : ''}`,
      [pickListId],
    );
  }

  /** Picked quantity per source line (for packing). */
  async picked(pickListId: string, sourceId: string) {
    return this.db.query<{ source_line_id: string; sku_id: string; reservation_id: string; picked: number }>(
      `SELECT source_line_id, sku_id, reservation_id, sum(qty_picked)::int AS picked FROM wms.pick_task
       WHERE pick_list_id = $1 AND source_id = $2 AND status <> 'cancelled'
       GROUP BY source_line_id, sku_id, reservation_id ORDER BY source_line_id`,
      [pickListId, sourceId],
    );
  }

  /** Tasks of one source document still waiting to be picked (dispatch rule §4.9 (c)). */
  async unpicked(sourceType: string, sourceId: string) {
    const r = await this.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM wms.pick_task t JOIN wms.pick_list pl ON pl.id = t.pick_list_id
       WHERE t.source_type = $1 AND t.source_id = $2 AND t.status = 'open' AND pl.status <> 'cancelled'`,
      [sourceType, sourceId],
    );
    return r!.n;
  }

  // =====================================================================================================
  // create
  // =====================================================================================================
  async create(v: z.infer<typeof S.PickListIn>) {
    if (v.purpose === 'transfer') return this.createForTransfer(v.transferId, v.assignedTo);
    return this.createOnline(v);
  }

  /** Transfer pick list (W6 "INV → WMS pick lists (reservations at WH)"): reserves the lines through INV. */
  private async createForTransfer(transferId: string, assignedTo?: string) {
    return this.db.tx(async () => {
      const t = (await this.transfers.get(transferId)) as unknown as {
        id: string;
        transferNo: string;
        fromLocationId: string;
        status: string;
        lines: { id: string; skuId: string; qtyRequested: number }[];
      };
      await this.assertAt('wms.pick.manage', t.fromLocationId);
      const active = await this.db.one(
        `SELECT 1 FROM wms.pick_list WHERE source_type = $1 AND source_id = $2 AND status <> 'cancelled'`,
        [TRANSFER_SOURCE, transferId],
      );
      if (active) throw AppError.conflict('WMS_PICK_LIST_EXISTS', 'The transfer already has a pick list');
      // A transfer already in `picking` (an earlier list was cancelled) keeps its reservations.
      if (t.status !== 'picking') await this.transfers.pick(transferId);
      const seeds: TaskSeed[] = [];
      for (const l of t.lines) {
        const res = (await this.stock.getReservation({ sourceType: 'transfer_line', sourceId: l.id })) as {
          id: string;
        };
        for (const a of await this.stock.reservationAllocations(res.id))
          seeds.push({
            sourceType: TRANSFER_SOURCE,
            sourceId: transferId,
            sourceLineId: l.id,
            reservationId: res.id,
            skuId: l.skuId,
            binId: a.binId,
            qty: a.qty,
          });
      }
      return this.insertList(t.fromLocationId, 'transfer', TRANSFER_SOURCE, transferId, assignedTo, seeds);
    });
  }

  /**
   * Online pick list: one fulfilment or a multi-order wave. OMS reserved the stock at payment; the list only points
   * the picker at the reserved bins. [ASM] OMS is not built: fulfilments and order lines are referenced by uuid.
   */
  private async createOnline(v: Extract<z.infer<typeof S.PickListIn>, { purpose: 'online' }>) {
    await this.assertAt('wms.pick.manage', v.locationId);
    return this.db.tx(async () => {
      const seeds: TaskSeed[] = [];
      for (const f of v.fulfilments) {
        const busy = await this.db.one(
          `SELECT 1 FROM wms.pick_task t JOIN wms.pick_list pl ON pl.id = t.pick_list_id
           WHERE t.source_type = $1 AND t.source_id = $2 AND pl.status <> 'cancelled' LIMIT 1`,
          [FULFILMENT_SOURCE, f.fulfilmentId],
        );
        if (busy)
          throw AppError.conflict('WMS_PICK_LIST_EXISTS', 'The fulfilment is already on a pick list', {
            fulfilmentId: f.fulfilmentId,
          });
        for (const l of f.lines) {
          const res = (await this.stock.getReservation(l.reservationId)) as {
            id: string;
            skuId: string;
            locationId: string;
            status: string;
          };
          if (res.status !== 'active' || res.locationId !== v.locationId)
            throw AppError.rule('WMS_RESERVATION_INVALID', 'The reservation is not active at this location', {
              reservationId: l.reservationId,
            });
          for (const a of await this.stock.reservationAllocations(res.id))
            seeds.push({
              sourceType: FULFILMENT_SOURCE,
              sourceId: f.fulfilmentId,
              sourceLineId: l.orderLineId,
              reservationId: res.id,
              skuId: res.skuId,
              binId: a.binId,
              qty: a.qty,
            });
        }
      }
      const single = v.fulfilments.length === 1 ? v.fulfilments[0]!.fulfilmentId : null;
      return this.insertList(
        v.locationId,
        'online',
        single ? FULFILMENT_SOURCE : null,
        single,
        v.assignedTo,
        seeds,
      );
    });
  }

  private async insertList(
    locationId: string,
    purpose: 'online' | 'transfer',
    sourceType: string | null,
    sourceId: string | null,
    assignedTo: string | undefined,
    seeds: TaskSeed[],
  ) {
    if (!seeds.length) throw AppError.rule('WMS_NOTHING_TO_PICK', 'Nothing to pick');
    const seq = await this.db.one<{ n: string }>(`SELECT nextval('wms.pick_list_seq')::text AS n`);
    const pl = await insertRow<PickListRow>(this.db, 'wms.pick_list', {
      pickListNo: `PCK-${seq!.n.padStart(6, '0')}`,
      locationId,
      purpose,
      sourceType,
      sourceId,
      assignedTo,
    });
    let n = 0;
    const tasks: PickTaskRow[] = [];
    for (const s of seeds)
      tasks.push(
        await insertRow<PickTaskRow>(this.db, 'wms.pick_task', {
          pickListId: pl.id,
          seq: ++n,
          sourceType: s.sourceType,
          sourceId: s.sourceId,
          sourceLineId: s.sourceLineId,
          reservationId: s.reservationId,
          skuId: s.skuId,
          binId: s.binId,
          qtyToPick: s.qty,
        }),
      );
    await this.audit.record({
      action: 'create',
      subjectType: PICK_SUBJECT,
      subjectId: pl.id,
      after: { ...pl, tasks: seeds },
    });
    await this.tpl.sendPickRequest({
      pickListId: pl.id,
      pickListNo: pl.pick_list_no,
      locationId,
      purpose,
      tasks: tasks.map((t) => ({
        taskId: t.id,
        skuId: t.sku_id,
        binId: t.bin_id,
        qty: t.qty_to_pick,
        sourceType: t.source_type,
        sourceId: t.source_id,
      })),
    });
    return this.get(pl.id);
  }

  // =====================================================================================================
  // execution
  // =====================================================================================================
  private async move(pl: PickListRow, action: Action, extra: Record<string, unknown> = {}) {
    const t = PickListMachine.transition(pl.status, action);
    if (!t.ok) throw AppError.conflict(t.code, t.message, t.details);
    await updateRow(this.db, 'wms.pick_list', pl.id, { status: t.value, ...extra });
    await this.audit.record({
      action: 'state_change',
      subjectType: PICK_SUBJECT,
      subjectId: pl.id,
      before: { status: pl.status },
      after: { status: t.value, action },
    });
    pl.status = t.value;
  }

  async assign(id: string, userId: string) {
    return this.db.tx(async () => {
      const pl = await lockRow<PickListRow>(this.db, 'wms.pick_list', id, 'Pick list');
      await this.assertAt('wms.task.assign', pl.location_id);
      await updateRow(this.db, 'wms.pick_list', id, { assignedTo: userId });
      await this.audit.record({
        action: 'update',
        subjectType: PICK_SUBJECT,
        subjectId: id,
        after: { assignedTo: userId },
      });
      return this.get(id);
    });
  }

  /** Scan-to-confirm (§4.9 (c)): the bin and the SKU barcode must match the task; never more than the task. */
  async confirm(id: string, taskId: string, v: z.infer<typeof S.PickConfirmIn>) {
    return this.db.tx(async () => {
      const pl = await lockRow<PickListRow>(this.db, 'wms.pick_list', id, 'Pick list');
      await this.assertAt('wms.pick.execute', pl.location_id);
      if (pl.status !== 'open' && pl.status !== 'in_progress')
        throw AppError.conflict('WMS_PICK_LIST_CLOSED', `Pick list is ${pl.status}`);
      const t = await this.db.one<PickTaskRow>(
        `SELECT * FROM wms.pick_task WHERE id = $1 AND pick_list_id = $2 FOR UPDATE`,
        [taskId, id],
      );
      if (!t) throw AppError.notFound('Pick task', taskId);
      if (t.status !== 'open') throw AppError.conflict('WMS_TASK_CLOSED', `Pick task is ${t.status}`);
      const bin = await this.stock.bin(pl.location_id, { binId: v.binId, code: v.binCode });
      if (bin.id !== t.bin_id)
        throw AppError.rule('WMS_WRONG_BIN', `Bin ${bin.code} is not the bin of this task`);
      const sku = await this.stock.skuByBarcode(v.barcode);
      if (sku !== t.sku_id)
        throw AppError.rule('WMS_WRONG_ITEM', 'The scanned SKU is not the SKU of this task');
      const picked = t.qty_picked + v.qty;
      if (picked > t.qty_to_pick)
        throw AppError.rule(
          'WMS_PICK_OVER',
          `Only ${t.qty_to_pick - t.qty_picked} left to pick on this task`,
          {
            qtyToPick: t.qty_to_pick,
            qtyPicked: t.qty_picked,
          },
        );
      await updateRow(this.db, 'wms.pick_task', t.id, {
        qtyPicked: picked,
        status: picked === t.qty_to_pick ? 'picked' : undefined,
        pickedBy: RequestContext.userId(),
        pickedAt: new Date(),
      });
      if (pl.status === 'open') await this.move(pl, 'start', { startedAt: new Date() });
      const open = await this.db.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM wms.pick_task WHERE pick_list_id = $1 AND status = 'open'`,
        [id],
      );
      if (open!.n === 0) await this.finish(pl);
      return this.get(id);
    });
  }

  private async finish(pl: PickListRow) {
    await this.move(pl, 'complete', { completedBy: RequestContext.userId(), completedAt: new Date() });
    await this.outbox.publish('wms.pick_list.completed', PICK_SUBJECT, pl.id, {
      pickListNo: pl.pick_list_no,
      purpose: pl.purpose,
      sourceType: pl.source_type,
      sourceId: pl.source_id,
    });
  }

  /** Supervisor closes the list; anything not picked is marked short (packing and dispatch use picked quantities). */
  async complete(id: string) {
    return this.db.tx(async () => {
      const pl = await lockRow<PickListRow>(this.db, 'wms.pick_list', id, 'Pick list');
      await this.assertAt('wms.pick.manage', pl.location_id);
      await this.db.query(
        `UPDATE wms.pick_task SET status = 'short', updated_at = now() WHERE pick_list_id = $1 AND status = 'open'`,
        [id],
      );
      await this.finish(pl);
      return this.get(id);
    });
  }

  /**
   * OMS: an order line was cancelled or changed size before packing (DQ 7.8). Its tasks on the fulfilment's lists are
   * cancelled so the units cannot be packed; picked units go back to their bin (picking moves no stock). Refused once
   * a live package holds the line. Returns the number of tasks cancelled.
   */
  async cancelLineTasks(fulfilmentId: string, orderLineId: string): Promise<number> {
    return this.db.tx(async () => {
      const packed = await this.db.one(
        `SELECT 1 FROM wms.package_line l JOIN wms.package k ON k.id = l.package_id
         WHERE k.fulfilment_id = $1 AND l.source_line_id = $2 AND k.status <> 'cancelled' LIMIT 1`,
        [fulfilmentId, orderLineId],
      );
      if (packed) throw AppError.conflict('WMS_LINE_PACKED', 'The line is already packed');
      const rows = await this.db.query(
        `UPDATE wms.pick_task SET status = 'cancelled', updated_at = now()
         WHERE source_type = $1 AND source_id = $2 AND source_line_id = $3 AND status <> 'cancelled' RETURNING id`,
        [FULFILMENT_SOURCE, fulfilmentId, orderLineId],
      );
      return rows.length;
    });
  }

  /** Cancel a list nothing was picked from. Reservations stay with the source document. */
  async cancel(id: string) {
    return this.db.tx(async () => {
      const pl = await lockRow<PickListRow>(this.db, 'wms.pick_list', id, 'Pick list');
      await this.assertAt('wms.pick.manage', pl.location_id);
      await this.move(pl, 'cancel');
      await this.db.query(
        `UPDATE wms.pick_task SET status = 'cancelled', updated_at = now() WHERE pick_list_id = $1`,
        [id],
      );
      return this.get(id);
    });
  }
}
