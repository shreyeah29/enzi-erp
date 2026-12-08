import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { ExceptionService } from '../ctl/index.js';
import { PackageService, PickService, ReceiptService } from '../wms/index.js';
import type * as S from './oms.schemas.js';
import { FulfilmentMachine, type FulfilmentAction, type FulfilmentStatus, IST_DATE } from './oms-rules.js';
import { type LineRow, OrderCore, type OrderRow, TEMPLATES } from './order-core.service.js';
import { COURIER, type CourierEvent, type CourierPort } from './ports.js';

export interface FulfilmentRow {
  id: string;
  fulfilment_no: string;
  order_id: string;
  location_id: string;
  pick_list_id: string | null;
  courier_code: string | null;
  awb_no: string | null;
  tracking_url: string | null;
  attempt_count: number;
  rto_receipt_id: string | null;
  status: FulfilmentStatus;
  shipped_at: Date | null;
}
interface FLineRow {
  id: string;
  fulfilment_id: string;
  order_line_id: string;
  qty: number;
  status: 'active' | 'removed';
}

export const FULFILMENT_SUBJECT = 'om.fulfilment';
/** WMS references fulfilments under this source type (wms FULFILMENT_SOURCE). */
const WMS_FULFILMENT_SOURCE = 'oms.fulfilment';

/** WMS reads run as the system actor: the caller (a customer or a webhook) has no warehouse scope. */
const sys = <T = unknown>(fn: () => Promise<unknown>): Promise<T> =>
  RequestContext.asSystem(fn, RequestContext.current().requestId) as Promise<T>;

/**
 * Fulfilment from the warehouse (spec §4.12, §6.8 W8): fulfilments and their WMS pick lists, courier booking through
 * CourierPort, dispatch (from `wms.package.dispatched`), tracking events, failed attempts with CTL exceptions and
 * return to origin after the third failure (DQ 9.9, AC-40).
 */
@Injectable()
export class FulfilmentService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OrderCore) private readonly core: OrderCore,
    @Inject(ExceptionService) private readonly exceptions: ExceptionService,
    @Inject(PickService) private readonly picks: PickService,
    @Inject(PackageService) private readonly packages: PackageService,
    @Inject(ReceiptService) private readonly receipts: ReceiptService,
    @Inject(COURIER) private readonly courier: CourierPort,
  ) {}

  // =====================================================================================================
  // reads
  // =====================================================================================================
  async list(q: z.infer<typeof S.FulfilmentListQuery>) {
    const p: unknown[] = [];
    const where = ['TRUE'];
    if (q.status) where.push(`f.status = $${p.push(q.status)}`);
    if (q.orderId) where.push(`f.order_id = $${p.push(q.orderId)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT f.*, o.order_no FROM om.fulfilment f JOIN om.online_order o ON o.id = f.order_id
         WHERE ${where.join(' AND ')} ORDER BY f.created_at DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }

  async get(id: string) {
    const f = await this.db.one<FulfilmentRow>(`SELECT * FROM om.fulfilment WHERE id = $1`, [id]);
    if (!f) throw AppError.notFound('Fulfilment', id);
    return this.view(f);
  }

  async view(f: FulfilmentRow) {
    const lines = await this.db.query(
      `SELECT fl.order_line_id, fl.qty, fl.status AS fulfilment_line_status, l.sku_id, l.status AS line_status
       FROM om.fulfilment_line fl JOIN om.order_line l ON l.id = fl.order_line_id WHERE fl.fulfilment_id = $1 ORDER BY l.line_no`,
      [f.id],
    );
    const attempts = await this.db.query(
      `SELECT attempt_no, attempted_at, outcome, failure_reason FROM om.delivery_attempt WHERE fulfilment_id = $1 ORDER BY attempt_no`,
      [f.id],
    );
    return {
      ...toApi(f),
      lines: toApiAll(lines),
      attempts: toApiAll(attempts),
      allowedActions: FulfilmentMachine.allowedActions(f.status),
    };
  }

  forOrder(orderId: string) {
    return this.db.query<FulfilmentRow>(
      `SELECT * FROM om.fulfilment WHERE order_id = $1 ORDER BY fulfilment_no`,
      [orderId],
    );
  }

  private async move(f: FulfilmentRow, action: FulfilmentAction, extra: Record<string, unknown> = {}) {
    const t = FulfilmentMachine.transition(f.status, action);
    if (!t.ok) throw AppError.conflict(t.code, t.message, t.details);
    await updateRow(this.db, 'om.fulfilment', f.id, { status: t.value, ...extra });
    await this.audit.record({
      action: 'state_change',
      subjectType: FULFILMENT_SUBJECT,
      subjectId: f.id,
      before: { status: f.status },
      after: { status: t.value, action },
    });
    f.status = t.value;
  }

  activeLines(fulfilmentId: string) {
    return this.db.query<FLineRow>(
      `SELECT * FROM om.fulfilment_line WHERE fulfilment_id = $1 AND status = 'active'`,
      [fulfilmentId],
    );
  }

  /** The live fulfilment a line is on, if any. */
  async fulfilmentOfLine(lineId: string) {
    return this.db.one<FulfilmentRow & { fl_id: string }>(
      `SELECT f.*, fl.id AS fl_id FROM om.fulfilment_line fl JOIN om.fulfilment f ON f.id = fl.fulfilment_id
       WHERE fl.order_line_id = $1 AND fl.status = 'active' AND f.status NOT IN ('cancelled','rto_received')
       ORDER BY f.created_at DESC LIMIT 1 FOR UPDATE OF f`,
      [lineId],
    );
  }

  // =====================================================================================================
  // create
  // =====================================================================================================
  /**
   * Fulfil confirmed, reserved lines that are on no live fulfilment: one fulfilment per stock location, each with an
   * online pick list in WMS (W8 "OMS → WMS: pick list"). `lineIds` limits the lines (partial shipment, DQ 7.7).
   */
  async fulfil(orderId: string, opts: { lineIds?: string[]; createPickList?: boolean } = {}) {
    return this.db.tx(async () => {
      const o = await this.core.lockOrder(orderId);
      const lines = (await this.core.lines(orderId, true)).filter(
        (l) => l.status === 'confirmed' && l.reservation_id && (!opts.lineIds || opts.lineIds.includes(l.id)),
      );
      if (opts.lineIds && lines.length !== opts.lineIds.length)
        throw AppError.rule(
          'OMS_LINE_NOT_FULFILLABLE',
          'Only confirmed lines with reserved stock can be fulfilled',
        );
      const byLoc = new Map<string, LineRow[]>();
      for (const l of lines) {
        const arr = byLoc.get(l.fulfilment_location_id!) ?? [];
        arr.push(l);
        byLoc.set(l.fulfilment_location_id!, arr);
      }
      const out: string[] = [];
      for (const [locationId, ls] of byLoc) {
        const seq = await this.db.one<{ n: string }>(`SELECT nextval('om.fulfilment_seq')::text AS n`);
        const f = await insertRow<FulfilmentRow>(this.db, 'om.fulfilment', {
          fulfilmentNo: `FUL-${seq!.n.padStart(7, '0')}`,
          orderId,
          locationId,
        });
        for (const l of ls) {
          await insertRow(
            this.db,
            'om.fulfilment_line',
            { fulfilmentId: f.id, orderLineId: l.id, qty: l.qty },
            { standard: false },
          );
          await this.core.moveLine(l, 'allocate');
        }
        await this.audit.record({
          action: 'create',
          subjectType: FULFILMENT_SUBJECT,
          subjectId: f.id,
          after: { orderNo: o.order_no, locationId, lines: ls.map((l) => l.id) },
        });
        if (opts.createPickList ?? true) {
          const pl = (await sys(() =>
            this.picks.create({
              purpose: 'online',
              locationId,
              fulfilments: [
                {
                  fulfilmentId: f.id,
                  lines: ls.map((l) => ({ orderLineId: l.id, reservationId: l.reservation_id! })),
                },
              ],
            }),
          )) as { id: string };
          await this.move(f, 'start_picking', { pickListId: pl.id });
        }
        out.push(f.id);
      }
      return out;
    });
  }

  async create(v: z.infer<typeof S.FulfilmentCreateIn>) {
    const ids = await this.fulfil(v.orderId, { lineIds: v.lineIds, createPickList: v.createPickList });
    if (!ids.length) throw AppError.rule('OMS_NOTHING_TO_FULFIL', 'No confirmed lines wait for a fulfilment');
    return Promise.all(ids.map((id) => this.get(id)));
  }

  /**
   * Take a line off its fulfilment before packing (cancel or size change). WMS cancels its pick tasks; a line already
   * in a package is refused with 409 OMS_LINE_ALREADY_PACKED (AC-36). An emptied fulfilment is cancelled.
   */
  async detachLine(lineId: string) {
    const f = await this.fulfilmentOfLine(lineId);
    if (!f) return;
    try {
      await this.picks.cancelLineTasks(f.id, lineId);
    } catch (e) {
      if (e instanceof AppError && e.code === 'WMS_LINE_PACKED')
        throw AppError.conflict(
          'OMS_LINE_ALREADY_PACKED',
          'The line is already packed and can no longer change',
        );
      throw e;
    }
    await this.db.query(`UPDATE om.fulfilment_line SET status = 'removed' WHERE id = $1`, [f.fl_id]);
    if (!(await this.activeLines(f.id)).length && FulfilmentMachine.can(f.status, 'cancel'))
      await this.move(f, 'cancel');
  }

  // =====================================================================================================
  // pick / pack / courier / dispatch
  // =====================================================================================================
  /** `wms.pick_list.completed`: lines with picked units become `picked`. */
  async onPickListCompleted(pickListId: string, sourceType: string | null, sourceId: string | null) {
    if (sourceType !== WMS_FULFILMENT_SOURCE || !sourceId) return;
    await this.db.tx(async () => {
      const f = await this.db.one<FulfilmentRow>(`SELECT * FROM om.fulfilment WHERE id = $1 FOR UPDATE`, [
        sourceId,
      ]);
      if (!f) return;
      const picked = await sys<Awaited<ReturnType<PickService['picked']>>>(() =>
        this.picks.picked(pickListId, f.id),
      );
      for (const p of picked) {
        if (p.picked <= 0) continue;
        const l = await this.db.one<LineRow>(`SELECT * FROM om.order_line WHERE id = $1 FOR UPDATE`, [
          p.source_line_id,
        ]);
        if (l?.status === 'allocated') await this.core.moveLine(l, 'pick');
      }
    });
  }

  private async packedPackages(f: FulfilmentRow) {
    const list = (await sys(() =>
      this.packages.list({ fulfilmentId: f.id, status: 'packed', limit: 100 }),
    )) as {
      id: string;
      weightKg: string | null;
    }[];
    const full: { id: string; weightKg: string | null; lines: { sourceLineId: string; qty: number }[] }[] =
      [];
    for (const p of list) full.push(await sys(() => this.packages.get(p.id)));
    return full;
  }

  /**
   * Book the courier for the packed parcels (I3): serviceability, AWB per parcel, then the WMS parcel labels carry
   * the AWB. The packed lines become `packed`; from here the customer can no longer cancel or change size.
   */
  async bookCourier(id: string) {
    return this.db.tx(async () => {
      const f = await lockRow<FulfilmentRow>(this.db, 'om.fulfilment', id, 'Fulfilment');
      if (!['created', 'picking', 'packed'].includes(f.status))
        throw AppError.conflict('OMS_FULFILMENT_STATE', `Fulfilment is ${f.status}`);
      const o = await this.core.lockOrder(f.order_id);
      const pkgs = await this.packedPackages(f);
      if (!pkgs.length)
        throw AppError.rule('OMS_NOTHING_PACKED', 'Pack the parcel in WMS before booking the courier');
      if (!(await this.courier.serviceable(o.ship_to_postal_code)))
        throw AppError.rule(
          'OMS_PIN_NOT_SERVICEABLE',
          `The courier does not serve pin code ${o.ship_to_postal_code}`,
        );
      const loc = await this.org.location(f.location_id);
      const b = await this.courier.book({
        fulfilmentNo: f.fulfilment_no,
        fromLocationCode: loc.code,
        toPostalCode: o.ship_to_postal_code,
        parcels: pkgs.map((p) => ({ packageId: p.id, weightKg: p.weightKg })),
      });
      for (const [i, p] of pkgs.entries())
        await sys(() =>
          this.packages.label(p.id, { courierCode: b.courierCode, courierAwb: b.parcelAwbs[i] ?? b.awbNo }),
        );
      const packedLines = new Set(pkgs.flatMap((p) => p.lines.map((l) => l.sourceLineId)));
      for (const l of await this.core.lines(o.id, true))
        if (packedLines.has(l.id) && (l.status === 'allocated' || l.status === 'picked'))
          await this.core.moveLine(l, 'pack');
      const booking = { courierCode: b.courierCode, awbNo: b.awbNo, trackingUrl: b.trackingUrl };
      if (f.status === 'packed') await updateRow(this.db, 'om.fulfilment', f.id, booking);
      else await this.move(f, 'pack', booking);
      await this.audit.record({
        action: 'update',
        subjectType: FULFILMENT_SUBJECT,
        subjectId: f.id,
        after: booking,
      });
      return this.get(id);
    });
  }

  /**
   * `wms.package.dispatched`: the fulfilment is handed over. Lines in the dispatched parcels ship; lines the
   * warehouse could not pick or pack leave this fulfilment and wait for the next one (partial shipment, DQ 7.7).
   */
  /** `fin.tax_document.issued` back-link: the fulfilment's GST invoice at dispatch (OD-30). */
  async linkTaxDocument(fulfilmentId: string, taxDocumentId: string) {
    await this.db.query(
      `UPDATE om.fulfilment SET tax_document_id = $2, updated_at = now() WHERE id = $1 AND tax_document_id IS DISTINCT FROM $2`,
      [fulfilmentId, taxDocumentId],
    );
  }

  async onDispatched(fulfilmentId: string, businessDate: string) {
    await this.db.tx(async () => {
      const f = await this.db.one<FulfilmentRow>(`SELECT * FROM om.fulfilment WHERE id = $1 FOR UPDATE`, [
        fulfilmentId,
      ]);
      if (!f || !FulfilmentMachine.can(f.status, 'hand_over')) return; // other parcels of the same dispatch
      const o = await this.core.lockOrder(f.order_id);
      const dispatched = (await sys(() =>
        this.packages.list({ fulfilmentId: f.id, status: 'dispatched', limit: 100 }),
      )) as { id: string }[];
      const shippedQty = new Map<string, number>();
      for (const p of dispatched) {
        const full = (await sys(() => this.packages.get(p.id))) as {
          lines: { sourceLineId: string; qty: number }[];
        };
        for (const l of full.lines)
          shippedQty.set(l.sourceLineId, (shippedQty.get(l.sourceLineId) ?? 0) + l.qty);
      }
      const lines = await this.core.lines(o.id, true);
      const shipped: LineRow[] = [];
      for (const fl of await this.activeLines(f.id)) {
        const l = lines.find((x) => x.id === fl.order_line_id)!;
        if ((shippedQty.get(l.id) ?? 0) >= l.qty) {
          await this.core.moveLine(l, 'ship');
          shipped.push(l);
        } else {
          // [ASM] Whole lines ship; a short line goes back to `confirmed` and keeps its reservation for the next fulfilment.
          await this.db.query(`UPDATE om.fulfilment_line SET status = 'removed' WHERE id = $1`, [fl.id]);
          await this.core.moveLine(l, 'reallocate');
        }
      }
      if (f.status === 'created' || f.status === 'picking') await this.move(f, 'pack');
      await this.move(f, 'hand_over', { shippedAt: new Date() });
      // [ASM OD-30] The GST tax invoice per fulfilment belongs to FIN `tax`, which is not built yet: tax_document_id
      // stays empty and FIN raises the invoice from om.fulfilment.shipped.
      await this.core.syncOrderStatus(o.id);
      const value = Decimal.sum(shipped.map((l) => l.line_total));
      await this.outbox.publish('om.fulfilment.shipped', FULFILMENT_SUBJECT, f.id, {
        fulfilmentId: f.id,
        fulfilmentNo: f.fulfilment_no,
        orderId: o.id,
        orderNo: o.order_no,
        customerId: o.customer_id,
        fulfilmentLocationId: f.location_id,
        locationId: f.location_id,
        businessDate,
        channel: 'online',
        courierCode: f.courier_code,
        awbNo: f.awb_no,
        shippedValue: value.toFixed(2),
        lines: shipped.map((l) => ({
          orderLineId: l.id,
          skuId: l.sku_id,
          qty: l.qty,
          unitPrice: l.unit_price,
          lineTotal: l.line_total,
          taxRatePct: l.tax_rate_pct,
        })),
      });
      await this.core.notify(o, TEMPLATES.shipped, {
        items: shipped.reduce((n, l) => n + l.qty, 0),
        courier: f.courier_code ?? '',
        awb: f.awb_no ?? '',
        trackingUrl: f.tracking_url ?? '',
      });
    });
  }

  // =====================================================================================================
  // tracking (courier webhooks or the manual status screen)
  // =====================================================================================================
  async onCourierEvent(ev: CourierEvent) {
    const f = await this.db.one<FulfilmentRow>(`SELECT * FROM om.fulfilment WHERE awb_no = $1 FOR UPDATE`, [
      ev.awbNo,
    ]);
    if (!f) throw AppError.notFound('Fulfilment with AWB', ev.awbNo);
    if (ev.status === 'other') return { fulfilmentId: f.id, ignored: true };
    return this.applyStatus(f, ev.status, ev.reason, ev.at, ev.eventId);
  }

  async manualEvent(id: string, v: z.infer<typeof S.ManualDeliveryEventIn>) {
    return this.db.tx(async () => {
      const f = await lockRow<FulfilmentRow>(this.db, 'om.fulfilment', id, 'Fulfilment');
      await this.applyStatus(f, v.status, v.reason ?? null, new Date(), null);
      return this.get(id);
    });
  }

  async initiateRto(id: string) {
    return this.manualEvent(id, {
      status: 'rto_initiated',
      reason: 'Return to origin requested by operations',
    });
  }

  private async applyStatus(
    f: FulfilmentRow,
    status: 'in_transit' | 'out_for_delivery' | 'delivered' | 'delivery_failed' | 'rto_initiated',
    reason: string | null,
    at: Date,
    eventId: string | null,
  ) {
    return this.db.tx(async () => {
      const o = await this.core.lockOrder(f.order_id);
      const payload = {
        fulfilmentId: f.id,
        fulfilmentNo: f.fulfilment_no,
        orderId: o.id,
        orderNo: o.order_no,
        customerId: o.customer_id,
        locationId: f.location_id,
        awbNo: f.awb_no,
        courierCode: f.courier_code,
      };
      if (status === 'in_transit') {
        if (f.status === 'in_transit') return { fulfilmentId: f.id, status: f.status };
        await this.move(f, 'in_transit');
      } else if (status === 'out_for_delivery') {
        if (f.status === 'out_for_delivery') return { fulfilmentId: f.id, status: f.status };
        await this.move(f, 'out_for_delivery');
        await this.outbox.publish('om.fulfilment.out_for_delivery', FULFILMENT_SUBJECT, f.id, payload);
        await this.core.notify(o, TEMPLATES.outForDelivery, { awb: f.awb_no ?? '' });
      } else if (status === 'delivered') {
        if (f.status === 'delivered') return { fulfilmentId: f.id, status: f.status };
        await this.move(f, 'deliver', { deliveredAt: at });
        await this.attempt(f, 'delivered', null, at, eventId);
        const lines = await this.shippedLines(f);
        for (const l of lines) await this.core.moveLine(l, 'deliver');
        await this.core.syncOrderStatus(o.id);
        const net = Decimal.sum(lines.map((l) => l.line_total));
        const points = Decimal.sum(lines.map((l) => l.points_allocated_value));
        // CRM earns loyalty on this event (crm/index.ts: customerId, fulfilmentId, pointsEligibleAmount | netPaidAmount).
        await this.outbox.publish('om.fulfilment.delivered', FULFILMENT_SUBJECT, f.id, {
          ...payload,
          deliveredAt: at.toISOString(),
          businessDate: IST_DATE(at),
          netPaidAmount: net.toFixed(2),
          pointsEligibleAmount: net.sub(points).toFixed(2),
          lines: lines.map((l) => ({
            orderLineId: l.id,
            skuId: l.sku_id,
            qty: l.qty,
            lineTotal: l.line_total,
          })),
        });
        await this.core.notify(o, TEMPLATES.delivered, { awb: f.awb_no ?? '' });
      } else if (status === 'delivery_failed') {
        const max = Number(await this.core.setting('max_delivery_attempts', 3));
        if (f.attempt_count >= max) return { fulfilmentId: f.id, status: f.status };
        if (f.status !== 'delivery_failed') await this.move(f, 'fail');
        const n = f.attempt_count + 1;
        const att = await this.attempt(f, 'failed', reason, at, eventId);
        await updateRow(this.db, 'om.fulfilment', f.id, { attemptCount: n });
        f.attempt_count = n;
        // Each failed attempt is an owned exception (DQ 11.2, AC-40).
        await this.exceptions.raise({
          exceptionType: 'failed_delivery',
          sourceType: 'om.delivery_attempt',
          sourceId: att.id,
          title: `Delivery attempt ${n} of ${max} failed for ${o.order_no} (AWB ${f.awb_no ?? '-'}): ${reason ?? 'no reason given'}`,
          locationId: f.location_id,
          data: { fulfilmentId: f.id, orderNo: o.order_no, attemptNo: n, reason },
        });
        await this.outbox.publish('om.fulfilment.delivery_failed', FULFILMENT_SUBJECT, f.id, {
          ...payload,
          attemptNo: n,
          reason,
          willReturnToOrigin: n >= max,
        });
        if (n >= max) await this.startRto(f, o);
        else
          await this.core.notify(o, TEMPLATES.deliveryFailed, {
            attempt: n,
            reason: reason ?? 'not reachable',
          });
      } else if (status === 'rto_initiated') {
        if (f.status === 'rto_initiated' || f.status === 'rto_received')
          return { fulfilmentId: f.id, status: f.status };
        await this.startRto(f, o);
      }
      return { fulfilmentId: f.id, status: f.status, attemptCount: f.attempt_count };
    });
  }

  private async attempt(
    f: FulfilmentRow,
    outcome: 'delivered' | 'failed',
    reason: string | null,
    at: Date,
    eventId: string | null,
  ) {
    return insertRow<{ id: string }>(
      this.db,
      'om.delivery_attempt',
      {
        fulfilmentId: f.id,
        attemptNo: Math.min(f.attempt_count + 1, 3),
        attemptedAt: at,
        outcome,
        failureReason: reason?.slice(0, 200) ?? null,
        courierEventId: eventId,
      },
      { standard: false },
    );
  }

  private async shippedLines(f: FulfilmentRow) {
    return this.db.query<LineRow>(
      `SELECT l.* FROM om.fulfilment_line fl JOIN om.order_line l ON l.id = fl.order_line_id
       WHERE fl.fulfilment_id = $1 AND fl.status = 'active' ORDER BY l.line_no FOR UPDATE OF l`,
      [f.id],
    );
  }

  /** RTO (DQ 9.9): the parcel comes back; WMS gets an `rto` receipt to take it in (W8 "WMS rto receipt"). */
  private async startRto(f: FulfilmentRow, o: OrderRow) {
    await this.move(f, 'rto');
    const lines = await this.shippedLines(f);
    const rc = (await sys(() =>
      this.receipts.create({
        locationId: f.location_id,
        sourceType: 'rto',
        sourceId: f.id,
        sourceRef: f.awb_no ?? f.fulfilment_no,
        note: `RTO of ${o.order_no} / ${f.fulfilment_no}`,
        lines: lines.map((l) => ({ skuId: l.sku_id, qtyExpected: String(l.qty) })),
      }),
    )) as { id: string };
    await updateRow(this.db, 'om.fulfilment', f.id, { rtoReceiptId: rc.id });
  }

  /**
   * `wms.receipt.completed` for an RTO receipt: the parcel is back at the warehouse (INV `rto_receipt` posted by WMS).
   * The lines are returned, the customer is told and refunded per policy (OD-09).
   */
  async onRtoReceived(fulfilmentId: string, receiptId: string) {
    await this.db.tx(async () => {
      const f = await this.db.one<FulfilmentRow>(`SELECT * FROM om.fulfilment WHERE id = $1 FOR UPDATE`, [
        fulfilmentId,
      ]);
      if (!f || f.status !== 'rto_initiated') return;
      const o = await this.core.lockOrder(f.order_id);
      await this.move(f, 'rto_receive');
      const lines = await this.shippedLines(f);
      for (const l of lines) await this.core.moveLine(l, 'return');
      // [ASM] The "return received" message also covers a parcel returned to origin; RTN uses it for customer returns.
      await this.core.notify(o, TEMPLATES.returnReceived, {});
      // The lines are `returned`, not cancelled: no `om.order_line.cancelled` (FIN would release an advance the invoice
      // already consumed). The refund travels on `om.fulfilment.rto_received` instead: RTN issues the store credit
      // (once per cancellation, as for cancellations) and FIN raises the credit note and posts the refund.
      const refund = await this.core.cancelAndRefund({
        order: o,
        lines,
        reasonCode: 'RTO',
        initiatedBy: 'system_rto',
        publishCancelled: false,
      });
      await this.outbox.publish('om.fulfilment.rto_received', FULFILMENT_SUBJECT, f.id, {
        fulfilmentId: f.id,
        fulfilmentNo: f.fulfilment_no,
        orderId: o.id,
        orderNo: o.order_no,
        customerId: o.customer_id,
        locationId: f.location_id,
        attemptNo: f.attempt_count,
        reason: 'Returned to origin after failed delivery',
        receiptId,
        businessDate: IST_DATE(),
        lines: lines.map((l) => ({
          orderLineId: l.id,
          skuId: l.sku_id,
          qty: l.qty,
          lineTotal: l.line_total,
        })),
        // The refund per policy (OD-09), shaped as on `om.order_line.cancelled`.
        cancellationId: refund.cancellationId,
        refund: { method: refund.refundMethod, amount: refund.refundAmount },
      });
      await this.core.syncOrderStatus(o.id);
    });
  }

  // =====================================================================================================
  // reports (§4.12 (e))
  // =====================================================================================================
  async failedDeliveries() {
    return toApiAll(
      await this.db.query(
        `SELECT f.fulfilment_no, o.order_no, f.courier_code, f.awb_no, f.status, f.attempt_count,
           (SELECT max(attempted_at) FROM om.delivery_attempt a WHERE a.fulfilment_id = f.id AND a.outcome = 'failed') AS last_failed_at
         FROM om.fulfilment f JOIN om.online_order o ON o.id = f.order_id
         WHERE f.attempt_count > 0 ORDER BY last_failed_at DESC NULLS LAST LIMIT 500`,
      ),
    );
  }

  async courierPerformance() {
    return toApiAll(
      await this.db.query(
        `SELECT coalesce(courier_code, '-') AS courier_code, count(*)::int AS shipped,
           count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
           count(*) FILTER (WHERE status IN ('rto_initiated','rto_received'))::int AS rto,
           count(*) FILTER (WHERE status = 'delivered' AND attempt_count = 0)::int AS first_attempt_delivered,
           round(avg(extract(epoch FROM delivered_at - shipped_at) / 86400.0)::numeric, 2)::text AS avg_days_to_deliver
         FROM om.fulfilment WHERE shipped_at IS NOT NULL GROUP BY 1 ORDER BY 1`,
      ),
    );
  }
}
