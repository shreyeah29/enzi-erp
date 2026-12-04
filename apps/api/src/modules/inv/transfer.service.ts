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
import { ExceptionService } from '../ctl/index.js';
import type * as S from './inv.schemas.js';
import { type PostedMovement, StockService } from './stock.service.js';

type Status =
  | 'draft'
  | 'approved'
  | 'picking'
  | 'dispatched'
  | 'received'
  | 'received_with_variance'
  | 'closed'
  | 'cancelled';
type Action =
  'approve' | 'pick' | 'dispatch' | 'receive' | 'receive_with_variance' | 'close' | 'resolve' | 'cancel';

/** Transfer lifecycle (spec §5.10.3). */
export const TransferMachine = new StateMachine<Status, Action>('Transfer order', {
  approve: { from: ['draft'], to: 'approved' },
  pick: { from: ['approved'], to: 'picking' },
  dispatch: { from: ['picking'], to: 'dispatched' },
  receive: { from: ['dispatched'], to: 'received' },
  receive_with_variance: { from: ['dispatched'], to: 'received_with_variance' },
  close: { from: ['received'], to: 'closed' },
  resolve: { from: ['received_with_variance'], to: 'closed' },
  cancel: { from: ['draft', 'approved'], to: 'cancelled' },
});

interface TransferRow {
  id: string;
  transfer_no: string;
  from_location_id: string;
  to_location_id: string;
  transfer_type: string;
  status: Status;
  row_version: number;
}
interface LineRow {
  id: string;
  line_no: number;
  sku_id: string;
  qty_requested: number;
  qty_picked: number | null;
  qty_dispatched: number | null;
  qty_received: number | null;
  qty_variance: number | null;
  variance_resolved: boolean;
}

const SOURCE = 'inv.transfer_order';

/** What a dispatch guard sees just before a transfer is dispatched (value = stock value put in transit). */
export interface TransferDispatchCheck {
  transferId: string;
  transferNo: string;
  fromLocationId: string;
  toLocationId: string;
  legalEntityId: string;
  interGstin: boolean;
  value: string;
}
/** Throws (an AppError) to refuse the dispatch; the dispatch transaction then rolls back. */
export type DispatchGuard = (c: TransferDispatchCheck) => Promise<void>;

/**
 * Transfers (spec §4.8, §6.6 W6): store replenishment, opening allocation, store-to-store and returns to the
 * warehouse. Picking reserves stock at the source; dispatch moves it to `in_transit` (held at the destination);
 * receipt by scanned quantities moves it to `available`. Differences raise a `stock_difference` exception.
 */
@Injectable()
export class TransferService {
  private readonly guards: DispatchGuard[] = [];

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(ExceptionService) private readonly exceptions: ExceptionService,
  ) {}

  /** Other modules veto dispatches here (FIN: e-way bill for inter-GSTIN transfers, spec §9.2 I7). */
  registerDispatchGuard(guard: DispatchGuard): void {
    this.guards.push(guard);
  }

  private async assertAt(perm: string, locationId: string) {
    const loc = await this.org.location(locationId);
    await this.access.assert(perm, { legalEntityId: loc.legalEntityId, locationId });
    return loc;
  }

  async list(q: z.infer<typeof S.TransferListQuery>) {
    const params: unknown[] = [];
    const where: string[] = [];
    if (q.status) {
      params.push(q.status);
      where.push(`t.status = $${params.length}`);
    }
    if (q.locationId) {
      params.push(q.locationId);
      where.push(`(t.from_location_id = $${params.length} OR t.to_location_id = $${params.length})`);
    }
    const f = await this.access.scopeFilter('inv.transfer.view');
    const a = scopeSql(f, null, 't.from_location_id', params);
    const b = scopeSql(f, null, 't.to_location_id', params);
    where.push(`(${a} OR ${b})`);
    params.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT t.* FROM inv.transfer_order t WHERE ${where.join(' AND ')} ORDER BY t.created_at DESC LIMIT $${params.length}`,
        params,
      ),
    );
  }

  async get(id: string) {
    const t = await this.db.one<TransferRow>(`SELECT * FROM inv.transfer_order WHERE id = $1`, [id]);
    if (!t) throw AppError.notFound('Transfer order', id);
    const f = await this.access.scopeFilter('inv.transfer.view');
    if (!f.all && !f.locationIds.includes(t.from_location_id) && !f.locationIds.includes(t.to_location_id)) {
      const fromLe = (await this.org.location(t.from_location_id)).legalEntityId;
      if (!f.legalEntityIds.includes(fromLe))
        throw AppError.forbidden('FORBIDDEN', 'Missing permission inv.transfer.view for this transfer');
    }
    const lines = await this.db.query(
      `SELECT * FROM inv.transfer_order_line WHERE transfer_id = $1 ORDER BY line_no`,
      [id],
    );
    return {
      ...toApi(t),
      lines: toApiAll(lines),
      allowedActions: TransferMachine.allowedActions(t.status),
    };
  }

  /**
   * Open transfer quantities not yet in the stock ledger, for planning (RPL). `outbound`: draft or approved transfers
   * from the given locations (picking already reserves stock, so it is excluded). `inbound`: draft, approved or
   * picking transfers to the given locations (not yet dispatched, so not yet in transit).
   */
  async pendingQty(v: { skuIds: string[]; locationIds: string[]; direction: 'outbound' | 'inbound' }) {
    if (!v.skuIds.length || !v.locationIds.length) return [];
    const loc = v.direction === 'outbound' ? 't.from_location_id' : 't.to_location_id';
    const statuses = v.direction === 'outbound' ? ['draft', 'approved'] : ['draft', 'approved', 'picking'];
    const rows = await this.db.query<{ location_id: string; sku_id: string; qty: string }>(
      `SELECT ${loc} AS location_id, l.sku_id, sum(l.qty_requested)::text AS qty
       FROM inv.transfer_order t JOIN inv.transfer_order_line l ON l.transfer_id = t.id
       WHERE ${loc} = ANY($1::uuid[]) AND l.sku_id = ANY($2::uuid[]) AND t.status = ANY($3::text[])
       GROUP BY ${loc}, l.sku_id`,
      [v.locationIds, v.skuIds, statuses],
    );
    return rows.map((r) => ({ locationId: r.location_id, skuId: r.sku_id, qty: Number(r.qty) }));
  }

  /** Create a draft transfer. Also used by RPL (replenishment runs) and allocation plans. */
  async create(v: S.TransferIn) {
    const from = await this.assertAt('inv.transfer.create', v.fromLocationId);
    const to = await this.org.location(v.toLocationId);
    if (from.id === to.id)
      throw AppError.rule('INV_TRANSFER_SAME_LOCATION', 'From and to locations must differ');
    // Transfers move stock inside one legal entity; cross-entity moves are intercompany sales (FIN) [ARCH].
    if (from.legalEntityId !== to.legalEntityId)
      throw AppError.rule('INV_TRANSFER_CROSS_ENTITY', 'A transfer must stay inside one legal entity');
    if (new Set(v.lines.map((l) => l.skuId)).size !== v.lines.length)
      throw AppError.badRequest('INV_TRANSFER_DUP_SKU', 'Each SKU may appear once per transfer');
    const info = await this.stock.skuInfo(v.lines.map((l) => l.skuId));
    if (info.length !== v.lines.length) throw AppError.notFound('SKU');
    return this.db.tx(async () => {
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('inv.transfer_seq')::text AS n`);
      const t = await insertRow<TransferRow>(this.db, 'inv.transfer_order', {
        transferNo: `TRF-${seq!.n.padStart(6, '0')}`,
        fromLocationId: from.id,
        toLocationId: to.id,
        transferType: v.transferType,
        sourceType: v.sourceType,
        sourceId: v.sourceId,
        plannedDispatchDate: v.plannedDispatchDate,
        note: v.note,
      });
      let n = 0;
      for (const l of v.lines)
        await insertRow(this.db, 'inv.transfer_order_line', {
          transferId: t.id,
          lineNo: ++n,
          skuId: l.skuId,
          qtyRequested: l.qty,
        });
      await this.audit.record({
        action: 'create',
        subjectType: SOURCE,
        subjectId: t.id,
        after: { ...t, lines: v.lines },
      });
      return this.get(t.id);
    });
  }

  private async move(t: TransferRow, action: Action, extra: Record<string, unknown> = {}) {
    const r = TransferMachine.transition(t.status, action);
    if (!r.ok) throw AppError.conflict(r.code, r.message, r.details);
    const row = await updateRow<TransferRow>(this.db, 'inv.transfer_order', t.id, {
      status: r.value,
      ...extra,
    });
    await this.audit.record({
      action: 'state_change',
      subjectType: SOURCE,
      subjectId: t.id,
      before: { status: t.status },
      after: { status: r.value, action },
    });
    return row;
  }

  private lines(id: string) {
    return this.db.query<LineRow>(
      `SELECT * FROM inv.transfer_order_line WHERE transfer_id = $1 ORDER BY line_no FOR UPDATE`,
      [id],
    );
  }

  async approve(id: string) {
    return this.db.tx(async () => {
      const t = await lockRow<TransferRow>(this.db, 'inv.transfer_order', id, 'Transfer order');
      await this.assertAt('inv.transfer.approve', t.from_location_id);
      await this.move(t, 'approve', { approvedBy: RequestContext.userId(), approvedAt: new Date() });
      return this.get(id);
    });
  }

  async cancel(id: string) {
    return this.db.tx(async () => {
      const t = await lockRow<TransferRow>(this.db, 'inv.transfer_order', id, 'Transfer order');
      await this.assertAt('inv.transfer.approve', t.from_location_id);
      await this.move(t, 'cancel');
      return this.get(id);
    });
  }

  /** Start picking: reserve every line at the source (§4.8 "reservations for transfers at picking"). */
  async pick(id: string) {
    return this.db.tx(async () => {
      const t = await lockRow<TransferRow>(this.db, 'inv.transfer_order', id, 'Transfer order');
      await this.assertAt('inv.transfer.dispatch', t.from_location_id);
      await this.move(t, 'pick');
      for (const l of await this.lines(id))
        await this.stock.reserve({
          skuId: l.sku_id,
          locationId: t.from_location_id,
          qty: l.qty_requested,
          sourceType: 'transfer_line',
          sourceId: l.id,
          expiresAt: null,
        });
      return this.get(id);
    });
  }

  /**
   * Dispatch: consume the reservations (− available at the source) and put the goods in transit. In-transit stock is
   * held at the destination location with status `in_transit` [ASM], so RPL sees "store in transit" directly.
   */
  async dispatch(id: string, v: z.infer<typeof S.DispatchIn>) {
    return this.db.tx(async () => {
      const t = await lockRow<TransferRow>(this.db, 'inv.transfer_order', id, 'Transfer order');
      await this.assertAt('inv.transfer.dispatch', t.from_location_id);
      const lines = await this.lines(id);
      const qtyOf = new Map((v.lines ?? []).map((l) => [l.skuId, l.qty]));
      for (const sku of qtyOf.keys())
        if (!lines.some((l) => l.sku_id === sku))
          throw AppError.rule('INV_TRANSFER_UNKNOWN_SKU', 'SKU is not on this transfer', { skuId: sku });
      await this.move(t, 'dispatch', { dispatchedBy: RequestContext.userId(), dispatchedAt: new Date() });
      const posted: PostedMovement[] = [];
      let total = 0;
      for (const l of lines) {
        const qty = qtyOf.get(l.sku_id) ?? l.qty_picked ?? l.qty_requested;
        if (qty > l.qty_requested)
          throw AppError.rule('INV_DISPATCH_OVER', 'Cannot dispatch more than requested', {
            skuId: l.sku_id,
          });
        const ref = { sourceType: 'transfer_line', sourceId: l.id };
        if (qty > 0) {
          const out = await this.stock.consume(ref, {
            movementType: 'transfer_dispatch',
            sourceType: SOURCE,
            sourceId: id,
            sourceLineId: l.id,
            qty,
          });
          const inTransit = await this.stock.post({
            movementType: 'transfer_dispatch',
            skuId: l.sku_id,
            locationId: t.to_location_id,
            stockStatus: 'in_transit',
            qty,
            sourceType: SOURCE,
            sourceId: id,
            sourceLineId: l.id,
          });
          posted.push(...out, inTransit);
        } else await this.stock.release(ref);
        total += qty;
        await updateRow(this.db, 'inv.transfer_order_line', l.id, {
          qtyPicked: l.qty_picked ?? qty,
          qtyDispatched: qty,
        });
      }
      if (total === 0) throw AppError.rule('INV_DISPATCH_EMPTY', 'Nothing to dispatch');
      const from = await this.org.location(t.from_location_id);
      const to = await this.org.location(t.to_location_id);
      const value = posted
        .filter((m) => m.stockStatus === 'in_transit')
        .reduce((s, m) => s + Number(m.value), 0)
        .toFixed(4);
      for (const guard of this.guards)
        await guard({
          transferId: id,
          transferNo: t.transfer_no,
          fromLocationId: from.id,
          toLocationId: to.id,
          legalEntityId: from.legalEntityId,
          interGstin: from.taxRegistrationId !== to.taxRegistrationId,
          value,
        });
      await this.outbox.publish('inv.transfer.dispatched', SOURCE, id, {
        transferNo: t.transfer_no,
        transferType: t.transfer_type,
        fromLocationId: from.id,
        toLocationId: to.id,
        legalEntityId: from.legalEntityId,
        // FIN raises a delivery challan / tax invoice when the GSTINs differ (OD-30).
        interGstin: from.taxRegistrationId !== to.taxRegistrationId,
        lines: (await this.lines(id)).map((l) => ({ lineId: l.id, skuId: l.sku_id, qty: l.qty_dispatched })),
        value,
      });
      return this.get(id);
    });
  }

  /**
   * Receive by scanned quantities (§6.6, §10.7). Matching quantities move in_transit → available. Short or excess
   * lines leave the difference open: the transfer becomes `received_with_variance` and a `stock_difference`
   * exception is raised for HO Inventory.
   */
  async receive(id: string, v: z.infer<typeof S.ReceiveIn>) {
    return this.db.tx(async () => {
      const t = await lockRow<TransferRow>(this.db, 'inv.transfer_order', id, 'Transfer order');
      await this.assertAt('inv.transfer.receive', t.to_location_id);
      const lines = await this.lines(id);
      const scanned = new Map<string, number>();
      for (const s of v.scans) {
        const skuId = s.skuId ?? (await this.stock.skuByBarcode(s.barcode!));
        if (!lines.some((l) => l.sku_id === skuId))
          throw AppError.rule('INV_TRANSFER_UNKNOWN_SKU', 'Scanned SKU is not on this transfer', { skuId });
        scanned.set(skuId, (scanned.get(skuId) ?? 0) + s.qty);
      }
      const variances: {
        lineId: string;
        skuId: string;
        dispatched: number;
        received: number;
        variance: number;
      }[] = [];
      for (const l of lines) {
        const dispatched = l.qty_dispatched ?? 0;
        const received = scanned.get(l.sku_id) ?? 0;
        const moved = Math.min(received, dispatched);
        if (moved > 0) {
          const base = {
            movementType: 'transfer_receipt' as const,
            skuId: l.sku_id,
            locationId: t.to_location_id,
            sourceType: SOURCE,
            sourceId: id,
            sourceLineId: l.id,
          };
          await this.stock.postMovements([
            { ...base, stockStatus: 'in_transit', qty: -moved },
            { ...base, stockStatus: 'available', qty: moved },
          ]);
        }
        await updateRow(this.db, 'inv.transfer_order_line', l.id, { qtyReceived: received });
        if (received !== dispatched)
          variances.push({
            lineId: l.id,
            skuId: l.sku_id,
            dispatched,
            received,
            variance: received - dispatched,
          });
      }
      const withVariance = variances.length > 0;
      await this.move(t, withVariance ? 'receive_with_variance' : 'receive', {
        receivedBy: RequestContext.userId(),
        receivedAt: new Date(),
      });
      if (withVariance) {
        const to = await this.org.location(t.to_location_id);
        await this.exceptions.raise({
          exceptionType: 'stock_difference',
          sourceType: SOURCE,
          sourceId: id,
          title: `Transfer ${t.transfer_no} received with ${variances.length} difference(s) at ${to.code}`,
          locationId: to.id,
          legalEntityId: to.legalEntityId,
          data: { transferNo: t.transfer_no, variances },
        });
      }
      await this.outbox.publish('inv.transfer.received', SOURCE, id, {
        transferNo: t.transfer_no,
        fromLocationId: t.from_location_id,
        toLocationId: t.to_location_id,
        hasVariance: withVariance,
        lines: (await this.lines(id)).map((l) => ({
          lineId: l.id,
          skuId: l.sku_id,
          qtyDispatched: l.qty_dispatched,
          qtyReceived: l.qty_received,
          qtyVariance: l.qty_variance,
        })),
      });
      return this.get(id);
    });
  }

  /**
   * HO resolves the differences (§5.10.4 `transfer_variance`): a shortage is written off from in_transit; an excess
   * is added to available stock at the destination. The CTL exception is resolved and the transfer closed.
   */
  async resolveVariance(id: string, v: z.infer<typeof S.ResolveVarianceIn>) {
    return this.db.tx(async () => {
      const t = await lockRow<TransferRow>(this.db, 'inv.transfer_order', id, 'Transfer order');
      await this.assertAt('inv.transfer.resolve', t.to_location_id);
      const reasonCodeId = await this.org.assertReason('discrepancy', v.reasonCode, v.note);
      await this.move(t, 'resolve');
      for (const l of await this.lines(id)) {
        const variance = l.qty_variance ?? 0;
        if (variance === 0 || l.variance_resolved) continue;
        await this.stock.post({
          movementType: 'transfer_variance',
          skuId: l.sku_id,
          locationId: t.to_location_id,
          stockStatus: variance < 0 ? 'in_transit' : 'available',
          qty: variance,
          sourceType: SOURCE,
          sourceId: id,
          sourceLineId: l.id,
          reasonCodeId,
        });
        await updateRow(this.db, 'inv.transfer_order_line', l.id, {
          varianceResolved: true,
          varianceReasonCodeId: reasonCodeId,
        });
      }
      await this.exceptions.resolveForSource(
        'stock_difference',
        SOURCE,
        id,
        v.reasonCode === 'EXCESS' ? 'ACCEPTED' : 'WRITTEN_OFF',
        v.note,
      );
      return this.get(id);
    });
  }

  async close(id: string) {
    return this.db.tx(async () => {
      const t = await lockRow<TransferRow>(this.db, 'inv.transfer_order', id, 'Transfer order');
      await this.assertAt('inv.transfer.receive', t.to_location_id);
      await this.move(t, 'close');
      return this.get(id);
    });
  }

  /** Incoming transfers for a store (POS "incoming" list). */
  incoming(locationId: string) {
    return this.list({ status: 'dispatched', locationId, limit: 200 });
  }
}
