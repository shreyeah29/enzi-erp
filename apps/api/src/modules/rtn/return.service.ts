import { Inject, Injectable, Logger } from '@nestjs/common';
import { Decimal, StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { MessagingService } from '../../platform/msg/messaging.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { CustomerService } from '../crm/index.js';
import { CaseService } from '../cs/index.js';
import { StockService } from '../inv/index.js';
import { OrderService } from '../oms/index.js';
import { ReceiptService } from '../wms/index.js';
import { REVERSE_PICKUP, type ReversePickupPort } from './ports.js';
import type * as S from './rtn.schemas.js';
import { StoreCreditService } from './store-credit.service.js';

type Status =
  | 'requested'
  | 'approved'
  | 'awaiting_item'
  | 'received'
  | 'inspected'
  | 'completed'
  | 'rejected'
  | 'cancelled';
type Action = 'approve' | 'await_item' | 'receive' | 'inspect' | 'complete' | 'reject';

/** Online return lifecycle (spec §5.16). Store returns arrive completed from the POS counter (§6.10). */
export const ReturnMachine = new StateMachine<Status, Action>('Return', {
  approve: { from: ['requested'], to: 'approved' },
  await_item: { from: ['approved'], to: 'awaiting_item' },
  receive: { from: ['awaiting_item'], to: 'received' },
  inspect: { from: ['received'], to: 'inspected' },
  complete: { from: ['inspected'], to: 'completed' },
  /** Refused before the goods arrive, or nothing passed inspection. */
  reject: { from: ['requested', 'approved', 'awaiting_item', 'inspected'], to: 'rejected' },
});

export interface ReturnRow {
  id: string;
  return_no: string;
  channel: 'store' | 'online';
  customer_id: string;
  original_type: 'pos_sale' | 'online_order';
  original_id: string;
  original_ref: string | null;
  pos_sale_id: string | null;
  location_id: string | null;
  pickup_method: 'courier' | 'self_ship' | null;
  pickup_awb: string | null;
  receipt_id: string | null;
  status: Status;
  policy_breaches: string[];
  credit_amount: string;
  row_version: number;
}
export interface ReturnLineRow {
  id: string;
  return_id: string;
  line_no: number;
  original_line_id: string | null;
  earn_source_type: string | null;
  earn_source_id: string | null;
  sku_id: string;
  qty: number;
  qty_received: number;
  unit_net: string;
  tax_amount: string;
  inspection_outcome: 'resaleable' | 'damaged' | 'rejected' | null;
  credit_amount: string;
  replacement_sku_id: string | null;
}
interface ExchangeRow {
  id: string;
  return_id: string;
  replacement_type: 'pos_sale' | 'online_order';
  replacement_id: string;
  replacement_ref: string | null;
  status: 'on_hold' | 'released' | 'cancelled' | 'completed';
}

export const RETURN_SUBJECT = 'rtn.return';
/** The WMS receipt source type for customer returns (wms ReceiptRow.source_type). */
const WMS_SOURCE = 'customer_return';
const D = (v: string | number | null | undefined) => Decimal.of(v ?? 0);
const fx = (d: Decimal) => d.toFixed(2);
type P = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** WMS / OMS calls run as the system actor: RTN has already checked the caller's own permission and scope. */
const sys = <T = unknown>(fn: () => Promise<unknown>): Promise<T> =>
  RequestContext.asSystem(fn, RequestContext.current().requestId) as Promise<T>;

/**
 * Returns and exchanges for both channels (spec §4.13, §6.9 W9, §6.10).
 *
 * Online: the customer requests from the account (window and condition check, OD-41; out of policy waits for
 * E-commerce Ops), an exchange creates a held replacement order in OMS, the courier collects (reverse pickup port) or
 * the customer self-ships, WMS receives the parcel on a `customer_return` receipt (INV `sale_return` into quarantine),
 * the warehouse inspects (resaleable → putaway to available, damaged → damaged status, rejected → back to the
 * customer, no credit, CS case), and completion refunds to store credit only with no fee (AC-32), reverses / restores
 * points through `rtn.return.completed` (CRM) and only then releases the replacement (AC-33).
 *
 * Store: POS captures the return at the counter and emits `pos.return.completed`; RTN records it, issues the store
 * credit and emits `rtn.return.completed` for CRM (CRM does not consume the POS event, so points move exactly once).
 */
@Injectable()
export class ReturnService {
  private readonly log = new Logger('RTN');

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(MessagingService) private readonly messaging: MessagingService,
    @Inject(StoreCreditService) private readonly credit: StoreCreditService,
    @Inject(OrderService) private readonly orders: OrderService,
    @Inject(ReceiptService) private readonly receipts: ReceiptService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(CaseService) private readonly cases: CaseService,
    @Inject(CustomerService) private readonly customers: CustomerService,
    @Inject(REVERSE_PICKUP) private readonly pickup: ReversePickupPort,
  ) {}

  // =====================================================================================================
  // helpers
  // =====================================================================================================
  private lock(id: string) {
    return lockRow<ReturnRow>(this.db, 'rtn.return_request', id, 'Return');
  }

  private lines(returnId: string, lock = false) {
    return this.db.query<ReturnLineRow>(
      `SELECT * FROM rtn.return_line WHERE return_id = $1 ORDER BY line_no${lock ? ' FOR UPDATE' : ''}`,
      [returnId],
    );
  }

  private exchange(returnId: string) {
    return this.db.one<ExchangeRow>(`SELECT * FROM rtn.exchange WHERE return_id = $1 FOR UPDATE`, [returnId]);
  }

  private async move(r: ReturnRow, action: Action, extra: Record<string, unknown> = {}) {
    const t = ReturnMachine.transition(r.status, action);
    if (!t.ok) throw AppError.conflict(t.code, t.message, t.details);
    await updateRow(this.db, 'rtn.return_request', r.id, { status: t.value, ...extra });
    await this.audit.record({
      action: 'state_change',
      subjectType: RETURN_SUBJECT,
      subjectId: r.id,
      before: { status: r.status },
      after: { status: t.value, action },
    });
    r.status = t.value;
  }

  /** Scope check for warehouse / store work on a return (its location). */
  private async assertAt(perm: string, r: ReturnRow) {
    if (!r.location_id) return this.access.assert(perm);
    const loc = await this.org.location(r.location_id);
    await this.access.assert(perm, { legalEntityId: loc.legalEntityId, locationId: loc.id });
  }

  /** Units of an original line already on live returns (not rejected at inspection, not refused / cancelled). */
  private async returnedQty(originalLineId: string): Promise<number> {
    const r = await this.db.one<{ n: number }>(
      `SELECT coalesce(sum(CASE WHEN rr.status IN ('requested','approved','awaiting_item') THEN l.qty
                                  ELSE l.qty_received END), 0)::int AS n
       FROM rtn.return_line l JOIN rtn.return_request rr ON rr.id = l.return_id
       WHERE l.original_line_id = $1 AND rr.status NOT IN ('rejected','cancelled')
         AND l.inspection_outcome IS DISTINCT FROM 'rejected'`,
      [originalLineId],
    );
    return r!.n;
  }

  private async nextNo() {
    const seq = await this.db.one<{ n: string }>(`SELECT nextval('rtn.return_seq')::text AS n`);
    return `RTN-${seq!.n.padStart(8, '0')}`;
  }

  private async message(customerId: string, templateCode: string, r: ReturnRow, vars: P = {}) {
    const c = await this.customers.contact(customerId);
    const email = c.preferredChannel === 'email' && c.email ? c.email : null;
    const recipient = email ?? c.phone;
    if (!recipient) return;
    await this.messaging.send({
      templateCode,
      channel: email ? 'email' : 'whatsapp',
      recipient,
      customerId,
      variables: { name: c.firstName ?? 'there', returnNo: r.return_no, ...(vars as Record<string, string>) },
      relatedType: RETURN_SUBJECT,
      relatedId: r.id,
    });
  }

  // =====================================================================================================
  // online request (W9)
  // =====================================================================================================
  /**
   * A return request against delivered lines of an online order (§6.9). Window and condition per OD-41: within policy
   * the request is approved at once; outside it waits for E-commerce Ops (`/approve`). Fee is always zero (DQ 9.5) and
   * there is no refund-method choice (store credit, DQ 9.6). Exchange lines create a held replacement order in OMS.
   */
  async requestOnline(orderNo: string, v: z.infer<typeof S.ReturnRequestIn>, customerId: string | null) {
    return this.db.tx(async () => {
      const ord = await this.orders.returnable({ orderNo }, customerId ?? undefined);
      // [ASM OD-41] 15 days after delivery; unworn with tags.
      const windowDays = Number(await this.credit.setting('return_window_days', 15));
      const needTags = (await this.credit.setting<boolean>('require_unworn_with_tags', true)) !== false;
      const breaches = new Set<string>();
      if (needTags && !v.unwornWithTags) breaches.add('condition');
      if (new Set(v.lines.map((l) => l.orderLineId)).size !== v.lines.length)
        throw AppError.badRequest('RTN_DUP_LINE', 'Each order line may appear once per return');
      const picked: { l: (typeof ord.lines)[number]; x: (typeof v.lines)[number]; reasonId: string }[] = [];
      for (const x of v.lines) {
        const l = ord.lines.find((o) => o.id === x.orderLineId);
        if (!l) throw AppError.notFound('Order line', x.orderLineId);
        if (l.status !== 'delivered')
          throw AppError.rule(
            'RTN_LINE_NOT_DELIVERED',
            `Line ${l.lineNo} is ${l.status}: only delivered items can be returned`,
          );
        const done = await this.returnedQty(l.id);
        if (x.qty > l.qty - done)
          throw AppError.rule('RTN_RETURN_QTY_EXCEEDED', 'More than was sold and not yet returned', {
            lineId: l.id,
            sold: l.qty,
            alreadyReturned: done,
          });
        const deliveredAt = l.deliveredAt ? new Date(l.deliveredAt).getTime() : null;
        if (!deliveredAt || Date.now() > deliveredAt + windowDays * 86_400_000)
          breaches.add('outside_window');
        picked.push({ l, x, reasonId: await this.org.assertReason('return', x.reasonCode, v.note) });
      }
      // [ASM] The goods go back to the warehouse that shipped the first line.
      const locationId = picked[0]!.l.fulfilmentLocationId;
      if (!locationId) throw AppError.rule('RTN_NO_FULFILMENT', 'The order line has no fulfilment');
      const rr = await insertRow<ReturnRow>(this.db, 'rtn.return_request', {
        returnNo: await this.nextNo(),
        channel: 'online',
        customerId: ord.order.customerId,
        originalType: 'online_order',
        originalId: ord.order.id,
        originalRef: ord.order.orderNo,
        locationId,
        pickupMethod: v.pickupMethod,
        policyBreaches: JSON.stringify([...breaches]),
        unwornWithTags: v.unwornWithTags,
        customerNote: v.note,
      });
      let n = 0;
      for (const { l, x, reasonId } of picked)
        await insertRow(this.db, 'rtn.return_line', {
          returnId: rr.id,
          lineNo: ++n,
          originalLineId: l.id,
          // CRM earned on the delivered fulfilment (om.fulfilment.delivered).
          earnSourceType: l.fulfilmentId ? 'om.fulfilment' : null,
          earnSourceId: l.fulfilmentId,
          skuId: l.skuId,
          qty: x.qty,
          reasonCodeId: reasonId,
          // Net paid per unit: the line total less any points share (points are restored separately, DQ 13.7).
          unitNet: D(l.lineTotal).sub(l.pointsAllocatedValue).div(l.qty).round(4).toFixed(4),
          taxAmount: D(l.taxAmount).mul(x.qty).div(l.qty).round(2).toFixed(4),
          replacementSkuId: x.exchangeSkuId,
        });
      const swaps = picked.filter((p) => p.x.exchangeSkuId);
      if (swaps.length) {
        const ex = await this.orders.createExchangeOrder({
          originalOrderId: ord.order.id,
          lines: swaps.map((p) => ({ originalLineId: p.l.id, skuId: p.x.exchangeSkuId!, qty: p.x.qty })),
          reference: rr.return_no,
        });
        await insertRow(this.db, 'rtn.exchange', {
          returnId: rr.id,
          replacementType: 'online_order',
          replacementId: ex.orderId,
          replacementRef: ex.orderNo,
          // [OWN DQ 9.7] Online: the replacement waits for the return.
          holdUntilReturnReceived: true,
        });
      }
      await this.audit.record({
        action: 'create',
        subjectType: RETURN_SUBJECT,
        subjectId: rr.id,
        after: {
          returnNo: rr.return_no,
          orderNo: ord.order.orderNo,
          lines: v.lines,
          policyBreaches: [...breaches],
          exchange: swaps.length > 0,
        },
      });
      if (!breaches.size) await this.start(rr, null);
      return this.get(rr.id);
    });
  }

  /** Approve and set the item moving: reverse pickup (or self-ship) and the expected WMS receipt. */
  private async start(r: ReturnRow, note: string | null) {
    await this.move(r, 'approve', { approvedBy: RequestContext.userId(), approvedAt: new Date() });
    const lines = await this.lines(r.id);
    const bySku = new Map<string, number>();
    for (const l of lines) bySku.set(l.sku_id, (bySku.get(l.sku_id) ?? 0) + l.qty);
    const rc = await sys<{ id: string }>(() =>
      this.receipts.create({
        locationId: r.location_id!,
        sourceType: WMS_SOURCE,
        sourceId: r.id,
        sourceRef: r.return_no,
        note: `Customer return ${r.return_no} of ${r.original_ref ?? ''}${note ? `: ${note}` : ''}`,
        lines: [...bySku].map(([skuId, qty]) => ({ skuId, qtyExpected: String(qty) })),
      }),
    );
    const extra: Record<string, unknown> = { receiptId: rc.id };
    if (r.pickup_method === 'courier') {
      // [ASM OD-24] Reverse pickup through the local adapter until the aggregator is chosen.
      const b = await this.pickup.book({
        returnNo: r.return_no,
        orderRef: r.original_ref ?? r.original_id,
        toLocationId: r.location_id!,
        units: lines.reduce((a, l) => a + l.qty, 0),
      });
      Object.assign(extra, { pickupAwb: b.awbNo, pickupCourier: b.courierCode, pickupStatus: 'booked' });
    }
    await this.move(r, 'await_item', extra);
  }

  /** E-commerce Ops approves a request outside the policy (§4.13 f). */
  async approve(id: string, v: z.infer<typeof S.ApproveIn>) {
    return this.db.tx(async () => {
      const r = await this.lock(id);
      if (r.channel !== 'online')
        throw AppError.rule('RTN_NOT_ONLINE', 'Only online returns are approved here');
      await this.start(r, v.note ?? null);
      return this.get(id);
    });
  }

  /** Refuse a request before the goods arrive; a held replacement is cancelled. */
  async reject(id: string, v: z.infer<typeof S.RejectIn>) {
    return this.db.tx(async () => {
      const r = await this.lock(id);
      if (r.status === 'inspected')
        throw AppError.rule('RTN_ALREADY_INSPECTED', 'Complete the inspected return instead');
      await this.move(r, 'reject', { rejectionNote: v.note });
      await this.cancelExchange(r, `Return ${r.return_no} refused: ${v.note}`);
      return this.get(id);
    });
  }

  /** Manual reverse-pickup tracking (until the courier's webhooks exist, OD-24). */
  async pickupUpdate(id: string, v: z.infer<typeof S.PickupIn>) {
    return this.db.tx(async () => {
      const r = await this.lock(id);
      await this.assertAt('rtn.return.receive', r);
      if (r.status !== 'awaiting_item' || r.pickup_method !== 'courier')
        throw AppError.conflict('RTN_NOT_AWAITING_PICKUP', `Return is ${r.status}`);
      await updateRow(this.db, 'rtn.return_request', id, { pickupStatus: v.status });
      await this.audit.record({
        action: 'update',
        subjectType: RETURN_SUBJECT,
        subjectId: id,
        after: { pickupStatus: v.status },
      });
      return this.get(id);
    });
  }

  // =====================================================================================================
  // receipt at the warehouse
  // =====================================================================================================
  /** `wms.receipt.completed` for a `customer_return` receipt: the parcel is in (INV `sale_return`, quarantine). */
  async onReceiptCompleted(returnId: string, receiptId: string) {
    return this.db.tx(async () => {
      const r = await this.db.one<ReturnRow>(`SELECT * FROM rtn.return_request WHERE id = $1 FOR UPDATE`, [
        returnId,
      ]);
      if (!r || r.status !== 'awaiting_item' || r.receipt_id !== receiptId) return null;
      const rc = await sys<{ status: string; lines: { skuId: string | null; qtyReceived: string }[] }>(() =>
        this.receipts.get(receiptId),
      );
      if (rc.status !== 'completed' && rc.status !== 'completed_with_variance')
        throw AppError.conflict('RTN_RECEIPT_OPEN', 'The warehouse receipt is not completed yet');
      // Received units per SKU, given to the return lines in order.
      const got = new Map<string, number>();
      for (const l of rc.lines)
        if (l.skuId) got.set(l.skuId, (got.get(l.skuId) ?? 0) + Math.floor(Number(l.qtyReceived)));
      const lines = await this.lines(r.id, true);
      for (const l of lines) {
        const left = got.get(l.sku_id) ?? 0;
        const take = Math.min(left, l.qty);
        got.set(l.sku_id, left - take);
        await updateRow(this.db, 'rtn.return_line', l.id, { qtyReceived: take });
        l.qty_received = take;
      }
      await this.move(r, 'receive', {
        receivedAt: new Date(),
        pickupStatus: r.pickup_method === 'courier' ? 'delivered' : undefined,
      });
      await this.outbox.publish('rtn.return.received', RETURN_SUBJECT, r.id, {
        returnId: r.id,
        returnNo: r.return_no,
        channel: r.channel,
        customerId: r.customer_id,
        locationId: r.location_id,
        receiptId,
        originalType: r.original_type,
        originalId: r.original_id,
        lines: lines.map((l) => ({
          returnLineId: l.id,
          originalLineId: l.original_line_id,
          skuId: l.sku_id,
          qty: l.qty,
          qtyReceived: l.qty_received,
        })),
      });
      // AC-38 "return received" order message.
      await this.orders.notifyReturn(r.original_id, 'returnReceived');
      return r.id;
    });
  }

  /** `/receive`: pick up a completed WMS receipt (the same step as the event, for a missed or delayed event). */
  async receive(id: string) {
    const r = await this.db.one<ReturnRow>(`SELECT * FROM rtn.return_request WHERE id = $1`, [id]);
    if (!r) throw AppError.notFound('Return', id);
    await this.assertAt('rtn.return.receive', r);
    if (r.status !== 'awaiting_item' || !r.receipt_id)
      throw AppError.conflict('RTN_NOT_AWAITING_ITEM', `Return is ${r.status}`);
    await this.onReceiptCompleted(id, r.receipt_id);
    return this.get(id);
  }

  // =====================================================================================================
  // inspection at the warehouse (DQ 9.8)
  // =====================================================================================================
  /**
   * Outcome per received line: `resaleable` → putaway to available; `damaged` → damaged status (kept, credited);
   * `rejected` → back to the customer at ENZI's cost, no credit, and a CS case (§6.9 "Rejected inspection").
   * Stock: the WMS receipt check releases resaleable units for putaway and moves the rest to damaged (`qc_reject`);
   * rejected units then leave the damaged bin (`return_inspection`).
   */
  async inspect(id: string, v: z.infer<typeof S.InspectIn>) {
    return this.db.tx(async () => {
      const r = await this.lock(id);
      await this.assertAt('rtn.return.inspect', r);
      if (r.status !== 'received') throw AppError.conflict('RTN_NOT_RECEIVED', `Return is ${r.status}`);
      const lines = await this.lines(id, true);
      const given = new Map(v.lines.map((l) => [l.lineId, l]));
      for (const k of given.keys())
        if (!lines.some((l) => l.id === k)) throw AppError.notFound('Return line', k);
      const toInspect = lines.filter((l) => l.qty_received > 0);
      const missing = toInspect.filter((l) => !given.has(l.id));
      if (missing.length)
        throw AppError.rule('RTN_INSPECTION_INCOMPLETE', 'Record an outcome for every received line', {
          lineIds: missing.map((l) => l.id),
        });

      // Stock through the WMS receipt check.
      const rc = await sys<{
        lines: { id: string; skuId: string | null; qtyReceived: string; qtyDamaged: string }[];
      }>(() => this.receipts.get(r.receipt_id!));
      const notGood = new Map<string, number>();
      const rejected = new Map<string, number>();
      for (const l of toInspect) {
        const o = given.get(l.id)!.outcome;
        if (o !== 'resaleable') notGood.set(l.sku_id, (notGood.get(l.sku_id) ?? 0) + l.qty_received);
        if (o === 'rejected') rejected.set(l.sku_id, (rejected.get(l.sku_id) ?? 0) + l.qty_received);
      }
      const release: { lineId: string; qtyRejected: string }[] = [];
      for (const l of rc.lines) {
        if (!l.skuId) continue;
        const want = notGood.get(l.skuId) ?? 0;
        // Units already scanned damaged at receipt are in damaged status; the check moves only the rest.
        const good = Number(l.qtyReceived) - Number(l.qtyDamaged);
        const already = Math.min(Number(l.qtyDamaged), want);
        const qty = Math.min(good, want - already);
        notGood.set(l.skuId, want - already - qty);
        if (qty > 0) release.push({ lineId: l.id, qtyRejected: String(qty) });
      }
      await sys(() => this.receipts.release(r.receipt_id!, { lines: release }));
      if (rejected.size) {
        const damagedBin = await this.stock.systemBin(r.location_id!, 'damaged');
        await this.stock.postMovements(
          [...rejected].map(([skuId, qty]) => ({
            movementType: 'return_inspection' as const,
            skuId,
            locationId: r.location_id!,
            binId: damagedBin,
            stockStatus: 'damaged' as const,
            qty: -qty,
            sourceType: RETURN_SUBJECT,
            sourceId: r.id,
          })),
        );
      }

      const by = RequestContext.userId();
      for (const l of toInspect) {
        const g = given.get(l.id)!;
        await updateRow(this.db, 'rtn.return_line', l.id, {
          inspectionOutcome: g.outcome,
          inspectionNote: g.note,
          inspectedBy: by,
          inspectedAt: new Date(),
        });
      }
      await this.move(r, 'inspect', { inspectedAt: new Date() });

      const bad = toInspect.filter((l) => given.get(l.id)!.outcome === 'rejected');
      if (bad.length) {
        const text =
          `Return ${r.return_no} (${r.original_ref ?? ''}): ${bad.length} line(s) rejected at inspection; send the items back to the customer at ENZI's cost. ${bad
            .map((l) => given.get(l.id)!.note)
            .filter(Boolean)
            .join('; ')}`.trim();
        // A system case (§6.9 "Rejected inspection"): opened by the system, not by the inspecting operator.
        await sys(() =>
          this.cases.openSystemCase({
            caseType: 'return_query',
            customerId: r.customer_id,
            relatedType: 'rtn.return',
            relatedId: r.id,
            subject: `Return ${r.return_no} rejected at inspection`,
            description: text.slice(0, 2000),
            priority: 'high',
            locationId: r.location_id,
          }),
        );
      }
      return this.get(id);
    });
  }

  // =====================================================================================================
  // completion: store credit, points, exchange release
  // =====================================================================================================
  /**
   * Complete an inspected online return: the accepted value is refunded to store credit only, no fee (AC-32); points
   * are reversed / restored by CRM from `rtn.return.completed`; a held exchange is released only now (AC-33), or
   * cancelled (and refunded as credit) when its line did not pass.
   */
  async complete(id: string) {
    return this.db.tx(async () => {
      const r = await this.lock(id);
      await this.assertAt('rtn.return.inspect', r);
      if (r.status !== 'inspected') throw AppError.conflict('RTN_NOT_INSPECTED', `Return is ${r.status}`);
      const lines = await this.lines(id, true);
      const accepted = lines.filter((l) => l.qty_received > 0 && l.inspection_outcome !== 'rejected');
      const ex = await this.exchange(id);
      // The exchange goes ahead only if every swapped line came back in full and passed.
      const swapped = lines.filter((l) => l.replacement_sku_id);
      const swapOk =
        !!ex &&
        ex.status === 'on_hold' &&
        swapped.every((l) => l.qty_received >= l.qty && l.inspection_outcome !== 'rejected');
      let credit = Decimal.ZERO;
      for (const l of accepted) {
        const value = D(l.unit_net).mul(l.qty_received).round(2);
        const refund = swapOk && l.replacement_sku_id ? Decimal.ZERO : value;
        credit = credit.add(refund);
        await updateRow(this.db, 'rtn.return_line', l.id, { creditAmount: refund.toFixed(4) });
        l.credit_amount = refund.toFixed(4);
      }
      if (!accepted.length) {
        await this.move(r, 'reject', { completedAt: new Date(), rejectionNote: 'Nothing passed inspection' });
        await this.cancelExchange(r, `Return ${r.return_no} rejected at inspection`);
        await this.message(r.customer_id, 'RTN_RETURN_REJECTED', r);
        return this.get(id);
      }
      // [OWN DQ 9.6] Store credit only; [OWN DQ 9.5] no fee.
      const issued = await this.credit.issue(r.customer_id, fx(credit), { type: RETURN_SUBJECT, id: r.id });
      await this.move(r, 'complete', {
        completedAt: new Date(),
        creditAmount: credit.toFixed(4),
        storeCreditEntryId: issued?.entry.id ?? null,
      });

      // OMS: fully returned lines become `returned`.
      if (r.original_type === 'online_order') {
        const done: string[] = [];
        const ord = await this.orders.returnable({ orderId: r.original_id });
        for (const l of accepted) {
          const ol = ord.lines.find((o) => o.id === l.original_line_id);
          if (ol && (await this.acceptedQty(ol.id)) >= ol.qty) done.push(ol.id);
        }
        if (done.length) await this.orders.markLinesReturned(r.original_id, done);
      }

      // Exchange: release (AC-33) or cancel.
      if (ex && ex.status === 'on_hold') {
        if (swapOk) {
          await this.orders.releaseExchangeOrder(ex.replacement_id, {
            returnNo: r.return_no,
            locationId: r.location_id,
          });
          await updateRow(this.db, 'rtn.exchange', ex.id, { status: 'released', releasedAt: new Date() });
        } else
          await this.cancelExchange(r, `Return ${r.return_no}: the exchanged item did not pass inspection`);
      }

      await this.publishCompleted(r, accepted, credit, issued?.entry.id ?? null, {});
      if (credit.gt(0))
        await this.orders.notifyReturn(r.original_id, 'refundIssued', {
          amount: fx(credit),
          method: 'ENZI store credit',
        });
      return this.get(id);
    });
  }

  private async acceptedQty(originalLineId: string): Promise<number> {
    const r = await this.db.one<{ n: number }>(
      `SELECT coalesce(sum(l.qty_received), 0)::int AS n FROM rtn.return_line l
       JOIN rtn.return_request rr ON rr.id = l.return_id
       WHERE l.original_line_id = $1 AND rr.status = 'completed' AND l.inspection_outcome IN ('resaleable','damaged')`,
      [originalLineId],
    );
    return r!.n;
  }

  private async cancelExchange(r: ReturnRow, note: string) {
    const ex = await this.exchange(r.id);
    if (!ex || ex.status !== 'on_hold') return;
    await this.orders.cancelExchangeOrder(ex.replacement_id, note.slice(0, 500));
    await updateRow(this.db, 'rtn.exchange', ex.id, { status: 'cancelled' });
  }

  /**
   * `rtn.return.completed`, one per document CRM earned on (crm/index.ts reads customerId, returnId,
   * originalSourceType, originalSourceId, returnedAmount, restorePoints). `returnedAmount` is the net value of the
   * accepted units (exchanged units too: the replacement earns again on its own delivery).
   */
  private async publishCompleted(
    r: ReturnRow,
    accepted: ReturnLineRow[],
    credit: Decimal,
    entryId: string | null,
    o: { restorePoints?: number; creditNoteNo?: string | null; returnedAmount?: string; saleType?: string },
  ) {
    const groups = new Map<string, { type: string; id: string; lines: ReturnLineRow[] }>();
    for (const l of accepted) {
      const type = l.earn_source_type ?? (r.original_type === 'pos_sale' ? 'pos.sale' : 'om.order');
      const sid = l.earn_source_id ?? r.original_id;
      const k = `${type}:${sid}`;
      const g = groups.get(k) ?? { type, id: sid, lines: [] };
      g.lines.push(l);
      groups.set(k, g);
    }
    for (const g of groups.values()) {
      const value = Decimal.sum(g.lines.map((l) => D(l.unit_net).mul(l.qty_received).round(2)));
      await this.outbox.publish('rtn.return.completed', RETURN_SUBJECT, r.id, {
        returnId: r.id,
        returnNo: r.return_no,
        channel: r.channel,
        customerId: r.customer_id,
        locationId: r.location_id,
        originalType: r.original_type,
        originalId: r.original_id,
        originalSourceType: g.type,
        originalSourceId: g.id,
        // CRM earn-base share (POS supplies its own figure for store returns).
        returnedAmount: o.returnedAmount ?? fx(value),
        // Points spent on the returned units to give back (POS figure; online orders take no points tender).
        restorePoints: o.restorePoints ?? 0,
        creditAmount: fx(credit),
        feeAmount: '0.00',
        refundMethod: 'store_credit',
        storeCreditEntryId: entryId,
        creditNoteNo: o.creditNoteNo ?? null,
        lines: g.lines.map((l) => ({
          returnLineId: l.id,
          originalLineId: l.original_line_id,
          skuId: l.sku_id,
          qty: l.qty_received,
          inspectionOutcome: l.inspection_outcome,
          creditAmount: D(l.credit_amount).toFixed(2),
          taxAmount: D(l.tax_amount).toFixed(2),
          exchanged: !!l.replacement_sku_id && D(l.credit_amount).isZero(),
        })),
      });
    }
  }

  // =====================================================================================================
  // store returns (§6.10) from POS
  // =====================================================================================================
  /**
   * `pos.return.completed`: the counter return is recorded as a completed RTN return, the refund goes to store credit
   * (DQ 9.6) and `rtn.return.completed` carries POS's earn-base share and points to restore to CRM (AC-32).
   * Idempotent per POS document.
   */
  async onPosReturn(aggregateId: string, p: P) {
    return this.db.tx(async () => {
      const saleId = str(p.saleId) ?? aggregateId;
      if (await this.db.one(`SELECT 1 FROM rtn.return_request WHERE pos_sale_id = $1`, [saleId])) return null;
      const customerId = str(p.customerId);
      const originalId = str(p.originalSourceId);
      if (!customerId || !originalId) {
        this.log.warn(`pos.return.completed ${saleId} without customer or original sale: not recorded`);
        return null;
      }
      type L = {
        lineId: string;
        skuId: string;
        qty: number;
        originalSaleLineId?: string;
        lineNet?: string;
        taxAmount?: string;
        inspectionOutcome?: string;
      };
      const kept = (Array.isArray(p.lines) ? p.lines : []) as L[];
      const rejectedLines = (Array.isArray(p.rejectedLines) ? p.rejectedLines : []) as L[];
      const refund = D(str(p.refundToStoreCredit) ?? '0').round(2);
      const now = new Date();
      // Recorded as completed: the counter already received and inspected the goods inside the POS transaction.
      const rr = await insertRow<ReturnRow>(this.db, 'rtn.return_request', {
        returnNo: await this.nextNo(),
        channel: 'store',
        customerId,
        originalType: 'pos_sale',
        originalId,
        originalRef: str(p.originalInvoiceNo),
        posSaleId: saleId,
        locationId: str(p.locationId),
        status: 'completed',
        creditAmount: refund.toFixed(4),
        creditNoteNo: str(p.creditNoteNo),
        receivedAt: now,
        inspectedAt: now,
        completedAt: now,
      });
      let n = 0;
      const lines: ReturnLineRow[] = [];
      for (const l of kept) {
        const net = D(l.lineNet ?? 0).abs();
        lines.push(
          await insertRow<ReturnLineRow>(this.db, 'rtn.return_line', {
            returnId: rr.id,
            lineNo: ++n,
            originalLineId: l.originalSaleLineId ?? null,
            earnSourceType: 'pos.sale',
            earnSourceId: originalId,
            skuId: l.skuId,
            qty: Math.abs(l.qty),
            qtyReceived: Math.abs(l.qty),
            unitNet: net
              .div(Math.abs(l.qty) || 1)
              .round(4)
              .toFixed(4),
            taxAmount: D(l.taxAmount ?? 0)
              .abs()
              .toFixed(4),
            inspectionOutcome: l.inspectionOutcome ?? 'resaleable',
            creditAmount: net.toFixed(4),
          }),
        );
      }
      for (const l of rejectedLines)
        await insertRow(this.db, 'rtn.return_line', {
          returnId: rr.id,
          lineNo: ++n,
          originalLineId: l.originalSaleLineId ?? null,
          skuId: l.skuId,
          qty: Math.abs(l.qty),
          qtyReceived: 0,
          inspectionOutcome: 'rejected',
        });
      if (p.saleType === 'exchange')
        await insertRow(this.db, 'rtn.exchange', {
          returnId: rr.id,
          replacementType: 'pos_sale',
          replacementId: saleId,
          replacementRef: str(p.saleNo),
          // In store the item is physically present: an immediate swap in one POS transaction (§4.13 b).
          holdUntilReturnReceived: false,
          status: 'completed',
          releasedAt: now,
        });
      await this.audit.record({
        action: 'create',
        subjectType: RETURN_SUBJECT,
        subjectId: rr.id,
        after: { returnNo: rr.return_no, channel: 'store', posSaleId: saleId, refund: fx(refund) },
      });
      const issued = await this.credit.issue(customerId, fx(refund), { type: RETURN_SUBJECT, id: rr.id });
      if (issued) {
        await updateRow(this.db, 'rtn.return_request', rr.id, { storeCreditEntryId: issued.entry.id });
        await this.message(customerId, 'RTN_STORE_CREDIT_ISSUED', rr, {
          amount: fx(refund),
          balance: issued.balance,
        });
      }
      const restorePoints = typeof p.restorePoints === 'number' ? p.restorePoints : 0;
      if (lines.length && restorePoints)
        await updateRow(this.db, 'rtn.return_line', lines[0]!.id, { pointsRestored: restorePoints });
      if (lines.length || restorePoints)
        await this.publishCompleted(rr, lines, refund, issued?.entry.id ?? null, {
          restorePoints,
          creditNoteNo: str(p.creditNoteNo) ?? null,
          returnedAmount: str(p.returnedAmount) ?? '0.00',
        });
      return rr.id;
    });
  }

  /** `om.order_line.cancelled` / `om.fulfilment.rto_received`: a refund per policy as store credit (OD-09), once per OMS cancellation. */
  async onOrderCancelled(p: P) {
    const refund = (p.refund ?? {}) as P;
    const customerId = str(p.customerId);
    const cancellationId = str(p.cancellationId);
    const amount = str(refund.amount);
    if (refund.method !== 'store_credit' || !customerId || !cancellationId || !amount || !D(amount).gt(0))
      return null;
    return this.credit.issue(
      customerId,
      amount,
      { type: 'om.cancellation', id: cancellationId },
      `Order ${str(p.orderNo) ?? ''} cancellation`,
    );
  }

  // =====================================================================================================
  // views and reports
  // =====================================================================================================
  async get(id: string) {
    const r = await this.db.one<ReturnRow & Record<string, unknown>>(
      `SELECT * FROM rtn.return_request WHERE id = $1`,
      [id],
    );
    if (!r) throw AppError.notFound('Return', id);
    const lines = await this.db.query(
      `SELECT l.*, rc.code AS reason_code FROM rtn.return_line l LEFT JOIN org.reason_code rc ON rc.id = l.reason_code_id
       WHERE l.return_id = $1 ORDER BY l.line_no`,
      [id],
    );
    const ex = await this.db.one(`SELECT * FROM rtn.exchange WHERE return_id = $1`, [id]);
    return {
      ...toApi(r),
      lines: toApiAll(lines),
      exchange: ex ? toApi(ex) : null,
      allowedActions: r.channel === 'online' ? ReturnMachine.allowedActions(r.status) : [],
    };
  }

  /** Staff view: scope-checked on the return's location. */
  async view(id: string) {
    const r = await this.db.one<ReturnRow>(`SELECT * FROM rtn.return_request WHERE id = $1`, [id]);
    if (!r) throw AppError.notFound('Return', id);
    await this.assertAt('rtn.return.view', r);
    return this.get(id);
  }

  async list(q: z.infer<typeof S.ReturnListQuery>) {
    const p: unknown[] = [];
    const where = [scopeSql(await this.access.scopeFilter('rtn.return.view'), null, 'r.location_id', p)];
    if (q.status) where.push(`r.status = ANY($${p.push(q.status.split(','))}::text[])`);
    if (q.channel) where.push(`r.channel = $${p.push(q.channel)}`);
    if (q.customerId) where.push(`r.customer_id = $${p.push(q.customerId)}`);
    if (q.locationId) where.push(`r.location_id = $${p.push(q.locationId)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT r.id, r.return_no, r.channel, r.customer_id, r.original_type, r.original_ref, r.location_id, r.status,
           r.policy_breaches, r.credit_amount, r.fee_amount, r.pickup_awb, r.requested_at, r.completed_at
         FROM rtn.return_request r WHERE ${where.join(' AND ')} ORDER BY r.requested_at DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }

  /** The customer's returns of one order (storefront). */
  async forOrder(orderNo: string, customerId: string) {
    const ord = await this.orders.returnable({ orderNo }, customerId);
    const rows = await this.db.query<{ id: string }>(
      `SELECT id FROM rtn.return_request WHERE original_type = 'online_order' AND original_id = $1 ORDER BY requested_at`,
      [ord.order.id],
    );
    return Promise.all(rows.map((x) => this.get(x.id)));
  }

  /** Returns by reason, style / SKU and size (fit insight, §4.13 e). */
  async byReason(q: z.infer<typeof S.ReportQuery>) {
    const p: unknown[] = [];
    const where = [`rr.status = 'completed'`];
    if (q.from) where.push(`rr.completed_at >= $${p.push(q.from)}::date`);
    if (q.to) where.push(`rr.completed_at < ($${p.push(q.to)}::date + 1)`);
    const rows = await this.db.query<{ sku_id: string }>(
      `SELECT rr.channel, coalesce(rc.code, 'UNSPECIFIED') AS reason_code, l.sku_id, count(*)::int AS lines,
         sum(l.qty_received)::int AS units, sum(l.credit_amount)::text AS credited
       FROM rtn.return_line l JOIN rtn.return_request rr ON rr.id = l.return_id
       LEFT JOIN org.reason_code rc ON rc.id = l.reason_code_id
       WHERE ${where.join(' AND ')} AND l.inspection_outcome IN ('resaleable','damaged')
       GROUP BY 1, 2, 3 ORDER BY units DESC LIMIT 1000`,
      p,
    );
    const codes = new Map(
      (await this.stock.skuInfo([...new Set(rows.map((r) => r.sku_id))])).map((s) => [s.id, s.skuCode]),
    );
    return toApiAll(rows).map((r) => ({ ...r, skuCode: codes.get((r as { skuId: string }).skuId) ?? null }));
  }

  /** Exchanges by channel and status (§4.13 e). */
  async exchanges() {
    return toApiAll(
      await this.db.query(
        `SELECT rr.channel, x.status, count(*)::int AS exchanges FROM rtn.exchange x
         JOIN rtn.return_request rr ON rr.id = x.return_id GROUP BY 1, 2 ORDER BY 1, 2`,
      ),
    );
  }

  async settings() {
    return toApiAll(await this.db.query(`SELECT key, value, description FROM rtn.setting ORDER BY key`));
  }

  async setSetting(key: string, value: number | boolean | null) {
    return this.db.tx(async () => {
      const before = await this.db.one(`SELECT value FROM rtn.setting WHERE key = $1 FOR UPDATE`, [key]);
      if (!before) throw AppError.notFound('Setting', key);
      await this.db.query(
        `UPDATE rtn.setting SET value = $2::jsonb, updated_at = now(), updated_by = $3 WHERE key = $1`,
        [key, JSON.stringify(value), RequestContext.userId()],
      );
      await this.audit.record({
        action: 'update',
        subjectType: 'rtn.setting',
        subjectId: null,
        before: { key, ...before },
        after: { key, value },
      });
      return this.settings();
    });
  }
}
