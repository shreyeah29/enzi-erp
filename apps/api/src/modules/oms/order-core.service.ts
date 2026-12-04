import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { MessagingService } from '../../platform/msg/messaging.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { CustomerService } from '../crm/index.js';
import {
  deriveOrderStatus,
  LineMachine,
  type LineStatus,
  ORDER_ACTION_FOR,
  OrderMachine,
  type OrderStatus,
  refundAmount,
} from './oms-rules.js';
import { PAYMENT_GATEWAY, type PaymentGatewayPort } from './ports.js';

export interface OrderRow {
  id: string;
  order_no: string;
  customer_id: string;
  is_guest_checkout: boolean;
  contact_phone: string;
  contact_email: string | null;
  ship_to_postal_code: string;
  is_member_priced: boolean;
  currency: string;
  items_total: string;
  shipping_charge: string;
  tax_total: string;
  order_total: string;
  refunded_total: string;
  payment_status: 'pending' | 'paid' | 'partially_refunded' | 'refunded' | 'failed';
  status: OrderStatus;
  placed_at: Date;
  payment_due_at: Date;
  paid_at: Date | null;
  row_version: number;
}
export interface LineRow {
  id: string;
  order_id: string;
  line_no: number;
  sku_id: string;
  style_colour_id: string;
  qty: number;
  unit_price: string;
  tax_rate_pct: string;
  line_total: string;
  fulfilment_location_id: string | null;
  reservation_id: string | null;
  status: LineStatus;
  points_allocated_value: string;
}
export interface IntentRow {
  id: string;
  order_id: string;
  gateway: string;
  gateway_order_ref: string;
  amount: string;
  method: string;
  status: 'created' | 'authorized' | 'captured' | 'failed' | 'refunded';
  gateway_payment_ref: string | null;
}

export const ORDER_SUBJECT = 'om.online_order';
export const LINE_SOURCE = 'online_order_line';

/** The six customer messages of DQ 7.12 (AC-38), plus the failed-attempt notice. */
export const TEMPLATES = {
  confirmed: 'OMS_ORDER_CONFIRMED',
  shipped: 'OMS_ORDER_SHIPPED',
  outForDelivery: 'OMS_OUT_FOR_DELIVERY',
  delivered: 'OMS_DELIVERED',
  returnReceived: 'OMS_RETURN_RECEIVED',
  refundIssued: 'OMS_REFUND_ISSUED',
  deliveryFailed: 'OMS_DELIVERY_FAILED',
} as const;

/**
 * Shared order mechanics used by checkout, customer changes and fulfilment: line and order transitions, refunds
 * per policy (OD-09) and customer notifications on the customer's channel (DQ 7.12).
 */
@Injectable()
export class OrderCore {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(MessagingService) private readonly messaging: MessagingService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(CustomerService) private readonly customers: CustomerService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGatewayPort,
  ) {}

  async setting<T>(key: string, fallback: T): Promise<T> {
    const r = await this.db.one<{ value: T }>(`SELECT value FROM om.setting WHERE key = $1`, [key]);
    return r?.value ?? fallback;
  }

  lockOrder(id: string) {
    return lockRow<OrderRow>(this.db, 'om.online_order', id, 'Order');
  }

  lines(orderId: string, lock = false) {
    return this.db.query<LineRow>(
      `SELECT * FROM om.order_line WHERE order_id = $1 ORDER BY line_no${lock ? ' FOR UPDATE' : ''}`,
      [orderId],
    );
  }

  /** Move a line through its state machine (audited). */
  async moveLine(
    l: LineRow,
    action: Parameters<typeof LineMachine.transition>[1],
    extra: Record<string, unknown> = {},
  ) {
    const t = LineMachine.transition(l.status, action);
    if (!t.ok) throw AppError.conflict(t.code, t.message, t.details);
    await updateRow(this.db, 'om.order_line', l.id, { status: t.value, ...extra });
    await this.audit.record({
      action: 'state_change',
      subjectType: 'om.order_line',
      subjectId: l.id,
      before: { status: l.status },
      after: { status: t.value, action },
    });
    l.status = t.value;
  }

  /** Move the order to the status its lines imply (through OrderMachine, audited). */
  async syncOrderStatus(orderId: string): Promise<OrderStatus> {
    const o = await this.lockOrder(orderId);
    const lines = await this.lines(orderId);
    if (o.status === 'pending_payment' || o.status === 'payment_failed') {
      if (lines.every((l) => l.status === 'pending_payment')) return o.status;
    }
    const target = deriveOrderStatus(lines.map((l) => l.status));
    await this.moveOrder(o, target);
    return target;
  }

  async moveOrder(o: OrderRow, target: OrderStatus, extra: Record<string, unknown> = {}) {
    if (o.status === target) return;
    const action = ORDER_ACTION_FOR[target];
    if (!action) throw AppError.conflict('INVALID_STATE_TRANSITION', `Order cannot return to ${target}`);
    let from = o.status;
    // A paid order passes through `confirmed` on its way (§5.15.1: payment captured AND reservation ok).
    if (
      (from === 'pending_payment' || from === 'payment_failed') &&
      target !== 'cancelled' &&
      action !== 'fail_payment'
    ) {
      if (target !== 'confirmed') {
        await this.moveOrder(o, 'confirmed');
        from = o.status;
      }
    }
    const t = OrderMachine.transition(from, action);
    if (!t.ok) throw AppError.conflict(t.code, t.message, t.details);
    await updateRow(this.db, 'om.online_order', o.id, {
      status: t.value,
      closedAt: t.value === 'closed' ? new Date() : undefined,
      ...extra,
    });
    await this.audit.record({
      action: 'state_change',
      subjectType: ORDER_SUBJECT,
      subjectId: o.id,
      before: { status: from },
      after: { status: t.value, action },
    });
    o.status = t.value;
  }

  // ---------- notifications ----------
  /** Transactional message on the customer's channel: Email when they prefer it and have an address, else WhatsApp. */
  async notify(o: OrderRow, templateCode: string, vars: Record<string, string | number>) {
    const c = await this.customers.contact(o.customer_id);
    const email = c.email ?? o.contact_email;
    const useEmail = c.preferredChannel === 'email' && !!email;
    await this.messaging.send({
      templateCode,
      channel: useEmail ? 'email' : 'whatsapp',
      recipient: useEmail ? email! : (c.phone ?? o.contact_phone),
      customerId: o.customer_id,
      variables: { name: c.firstName ?? 'there', orderNo: o.order_no, ...vars },
      relatedType: ORDER_SUBJECT,
      relatedId: o.id,
      // §9.2 I4: a failed WhatsApp order message falls back to e-mail when the customer has an address.
      fallbackEmail: useEmail ? null : (email ?? null),
    });
  }

  // ---------- cancellations and refunds ----------
  /**
   * Record a cancellation of lines already moved to `cancelled` (or `returned`) and refund what was paid for them per
   * the refund policy (OD-09: store credit by default). Publishes `om.order_line.cancelled` per line.
   */
  async cancelAndRefund(v: {
    order: OrderRow;
    lines: LineRow[];
    reasonCode: string;
    note?: string | null;
    initiatedBy: 'customer' | 'ops' | 'system_stock_unavailable' | 'system_rto';
    publishCancelled?: boolean;
  }) {
    const o = v.order;
    const reasonId = await this.org.assertReason('cancellation', v.reasonCode, v.note);
    const all = await this.lines(o.id);
    const paid = o.payment_status !== 'pending' && o.payment_status !== 'failed';
    const fullyGone = all.every((l) => l.status === 'cancelled' || l.status === 'returned');
    const amount = paid
      ? refundAmount({
          cancelledLineTotals: v.lines.map((l) => l.line_total),
          shippingCharge: o.shipping_charge,
          orderFullyCancelled: all.every((l) => l.status === 'cancelled'),
          paid: o.order_total,
          alreadyRefunded: o.refunded_total,
        })
      : Decimal.ZERO;
    // [ASM OD-09] Store credit unless the policy setting switches to the original method.
    const method = String(await this.setting('refund_method', 'store_credit')) as
      'store_credit' | 'original_method';
    let gatewayRefundRef: string | null = null;
    if (amount.gt(0) && method === 'original_method') {
      const intent = await this.db.one<IntentRow>(
        `SELECT * FROM om.payment_intent WHERE order_id = $1 AND status = 'captured' ORDER BY captured_at DESC LIMIT 1`,
        [o.id],
      );
      if (!intent?.gateway_payment_ref)
        throw AppError.rule('OMS_NO_CAPTURED_PAYMENT', 'No captured payment to refund');
      gatewayRefundRef = (
        await this.gateway.refund({
          gatewayPaymentRef: intent.gateway_payment_ref,
          amount: amount.toFixed(2),
        })
      ).refundRef;
    }
    const c = await insertRow<{ id: string }>(this.db, 'om.cancellation', {
      orderId: o.id,
      orderLineIds: v.lines.map((l) => l.id),
      reasonCodeId: reasonId,
      note: v.note ?? null,
      initiatedBy: v.initiatedBy,
      refundMethod: amount.gt(0) ? method : null,
      refundAmount: amount.toFixed(4),
      // [ASM] Store credit is booked by RTN (store-credit ledger) from om.order_line.cancelled; the customer is told now.
      refundStatus: amount.gt(0) ? 'issued' : 'none',
      gatewayRefundRef,
    });
    await this.audit.record({
      action: 'create',
      subjectType: 'om.cancellation',
      subjectId: c.id,
      after: { orderId: o.id, lines: v.lines.map((l) => l.id), amount: amount.toFixed(2), method },
    });
    if (amount.gt(0)) {
      const refunded = Decimal.of(o.refunded_total).add(amount);
      const status = refunded.gte(o.order_total) ? 'refunded' : 'partially_refunded';
      await updateRow(this.db, 'om.online_order', o.id, {
        refundedTotal: refunded.toFixed(4),
        paymentStatus: status,
      });
      o.refunded_total = refunded.toFixed(4);
      o.payment_status = status;
      await this.notify(o, TEMPLATES.refundIssued, {
        amount: amount.toFixed(2),
        method: method === 'store_credit' ? 'ENZI store credit' : 'a refund to your original payment method',
      });
    }
    if (v.publishCancelled ?? true)
      for (const l of v.lines)
        await this.outbox.publish('om.order_line.cancelled', 'om.order_line', l.id, {
          orderId: o.id,
          orderNo: o.order_no,
          customerId: o.customer_id,
          orderLineId: l.id,
          skuId: l.sku_id,
          qty: l.qty,
          lineTotal: l.line_total,
          initiatedBy: v.initiatedBy,
          reasonCode: v.reasonCode,
          cancellationId: c.id,
          refund: { method: amount.gt(0) ? method : null, amount: amount.toFixed(2), gatewayRefundRef },
          orderFullyCancelled: fullyGone,
          by: RequestContext.actor().type,
        });
    return {
      cancellationId: c.id,
      refundAmount: amount.toFixed(2),
      refundMethod: amount.gt(0) ? method : null,
    };
  }
}
