import { Inject, Injectable, Logger } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { type LocationInfo, OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { CustomerService, LoyaltyService, OtpService } from '../crm/index.js';
import { StockService } from '../inv/index.js';
import { SellabilityService, StyleService } from '../pim/index.js';
import { CatalogueService } from './catalogue.service.js';
import { CustomerSession } from './customer-session.js';
import { FulfilmentService } from './fulfilment.service.js';
import type * as S from './oms.schemas.js';
import { CHANGEABLE, includedTax, LineMachine } from './oms-rules.js';
import {
  type IntentRow,
  LINE_SOURCE,
  type LineRow,
  ORDER_SUBJECT,
  OrderCore,
  type OrderRow,
  TEMPLATES,
} from './order-core.service.js';
import {
  COURIER,
  type CourierPort,
  type GatewayEvent,
  PAYMENT_GATEWAY,
  PAYMENT_METHODS,
  type PaymentGatewayPort,
} from './ports.js';

/**
 * Online orders (spec §4.12, §6.8 W8): phone + OTP sign-in and guest checkout that creates the customer (AC-39),
 * prepaid payment through PaymentGatewayPort, stock locked only when the gateway confirms capture (AC-35), customer
 * cancel / size change until packed (AC-36), and the order views for the customer and for e-commerce operations.
 */
@Injectable()
export class OrderService {
  private readonly log = new Logger('OMS');

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OrderCore) private readonly core: OrderCore,
    @Inject(CatalogueService) private readonly catalogue: CatalogueService,
    @Inject(FulfilmentService) private readonly fulfilments: FulfilmentService,
    @Inject(CustomerSession) private readonly session: CustomerSession,
    @Inject(CustomerService) private readonly customers: CustomerService,
    @Inject(LoyaltyService) private readonly loyalty: LoyaltyService,
    @Inject(OtpService) private readonly otp: OtpService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(StyleService) private readonly styles: StyleService,
    @Inject(SellabilityService) private readonly sellability: SellabilityService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGatewayPort,
    @Inject(COURIER) private readonly courier: CourierPort,
  ) {}

  paymentMethods() {
    // Prepaid only (DQ 7.1, 7.6): there is no cash-on-delivery option (AC-39).
    return { gateway: this.gateway.name, methods: [...PAYMENT_METHODS], cashOnDelivery: false };
  }

  // =====================================================================================================
  // sign-in by phone + OTP
  // =====================================================================================================
  requestOtp(v: z.infer<typeof S.OtpRequestIn>) {
    return this.otp.request(v.phone, v.purpose);
  }

  /** Verify a `customer_login` code; the customer is created on first sign-in (DQ 7.11). */
  async verifyOtp(v: z.infer<typeof S.OtpVerifyIn>) {
    return this.db.tx(async () => {
      await this.otp.verify(v.challengeId, v.code, { phone: v.phone, purpose: 'customer_login' });
      const { customer, created } = await this.customerFor(v);
      return { ...(await this.session.issue(customer.id)), customerNo: customer.customer_no, created };
    });
  }

  private customerFor(v: {
    phone: string;
    firstName?: string;
    lastName?: string;
    email?: string;
    preferredChannel?: 'whatsapp' | 'email';
    consents: {
      channel: 'whatsapp' | 'email' | 'sms';
      purpose: 'transactional' | 'marketing';
      granted: boolean;
    }[];
    consentTextVersion: string;
  }) {
    return this.customers.findOrCreateByPhone(
      {
        phone: v.phone,
        firstName: v.firstName,
        lastName: v.lastName,
        email: v.email,
        preferredChannel: v.preferredChannel,
        consents: v.consents,
        consentTextVersion: v.consentTextVersion,
      },
      'online',
      'web',
    );
  }

  // =====================================================================================================
  // checkout
  // =====================================================================================================
  /**
   * Cart → order (pending_payment, price snapshot) → gateway order (W8). A guest proves the phone with a
   * `guest_checkout` OTP and gets a customer account (AC-39). Availability is checked but nothing is reserved.
   */
  async checkout(v: z.infer<typeof S.CheckoutIn>, sessionCustomerId: string | null) {
    return this.db.tx(async () => {
      let customerId = sessionCustomerId;
      let guest = false;
      let created = false;
      if (!customerId) {
        if (!v.guest)
          throw AppError.unauthorized(
            'Sign in, or verify your phone for guest checkout',
            'OMS_SESSION_REQUIRED',
          );
        await this.otp.verify(v.guest.challengeId, v.guest.code, {
          phone: v.guest.phone,
          purpose: 'guest_checkout',
        });
        const r = await this.customerFor(v.guest);
        customerId = r.customer.id;
        created = r.created;
        guest = true;
      }
      const cart = await this.catalogue.cartRow(v.cartToken, true);
      if (cart.status !== 'open') throw AppError.conflict('OMS_CART_CLOSED', `The cart is ${cart.status}`);
      if (cart.customer_id && cart.customer_id !== customerId) throw AppError.notFound('Cart');
      if (!cart.lines.length) throw AppError.rule('OMS_CART_EMPTY', 'The cart is empty');
      if (!(await this.courierServes(v.shipTo.postalCode)))
        throw AppError.rule(
          'OMS_PIN_NOT_SERVICEABLE',
          `We cannot deliver to pin code ${v.shipTo.postalCode} yet`,
        );
      const member = await this.loyalty.isMember(customerId);
      const priced = await this.catalogue.priceLines(cart.lines, member);
      const short = priced.filter((l) => !l.inStock);
      if (short.length)
        throw AppError.conflict('OMS_OUT_OF_STOCK', 'Some items are no longer available', {
          skus: short.map((l) => ({ skuId: l.skuId, available: l.available })),
        });
      const items = Decimal.sum(priced.map((l) => l.lineTotal));
      const ship = await this.catalogue.shippingFor(items);
      const total = items.add(ship);
      const tax = Decimal.sum(priced.map((l) => includedTax(Decimal.of(l.lineTotal), l.taxRatePct)));
      const contact = await this.customers.contact(customerId);
      const timeout = Number(await this.core.setting('payment_timeout_minutes', 30));
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('om.order_seq')::text AS n`);
      const o = await insertRow<OrderRow>(this.db, 'om.online_order', {
        orderNo: `ENZ-${seq!.n.padStart(8, '0')}`,
        customerId,
        cartId: cart.id,
        isGuestCheckout: guest,
        contactPhone: contact.phone ?? v.guest?.phone,
        contactEmail: v.email ?? contact.email ?? null,
        shipToName: v.shipTo.name,
        shipToLine1: v.shipTo.line1,
        shipToLine2: v.shipTo.line2,
        shipToCity: v.shipTo.city,
        shipToStateCode: v.shipTo.stateCode,
        shipToPostalCode: v.shipTo.postalCode,
        placeOfSupplyState: v.shipTo.stateCode,
        isMemberPriced: member,
        itemsTotal: items.toFixed(4),
        shippingCharge: ship.toFixed(4),
        taxTotal: tax.toFixed(4),
        orderTotal: total.toFixed(4),
        paymentDueAt: new Date(Date.now() + timeout * 60_000),
      });
      let n = 0;
      for (const l of priced)
        await insertRow(this.db, 'om.order_line', {
          orderId: o.id,
          lineNo: ++n,
          skuId: l.skuId,
          styleColourId: l.styleColourId,
          qty: l.qty,
          unitPrice: l.unitPrice,
          mrp: l.mrp,
          taxRatePct: l.taxRatePct,
          taxAmount: includedTax(Decimal.of(l.lineTotal), l.taxRatePct).toFixed(4),
          lineTotal: l.lineTotal,
          priceListItemId: l.priceListItemId,
        });
      const g = await this.gateway.createOrder({
        receipt: o.order_no,
        amount: total.toFixed(2),
        currency: 'INR',
        method: v.paymentMethod,
      });
      await insertRow(this.db, 'om.payment_intent', {
        orderId: o.id,
        gateway: this.gateway.name,
        gatewayOrderRef: g.gatewayOrderRef,
        amount: total.toFixed(4),
        method: v.paymentMethod,
      });
      await this.catalogue.closeCart(cart.id);
      await this.audit.record({
        action: 'create',
        subjectType: ORDER_SUBJECT,
        subjectId: o.id,
        after: { orderNo: o.order_no, total: total.toFixed(2), lines: priced.length, guest },
      });
      return {
        order: await this.view(o.id),
        payment: {
          gateway: this.gateway.name,
          gatewayOrderRef: g.gatewayOrderRef,
          amount: total.toFixed(2),
          method: v.paymentMethod,
          checkoutParams: g.checkoutParams,
        },
        customer: { created, guest },
        ...(await this.session.issue(customerId)),
      };
    });
  }

  private courierServes(pin: string) {
    return this.courier.serviceable(pin);
  }

  // =====================================================================================================
  // payment
  // =====================================================================================================
  /** A verified gateway webhook (idempotency per event is in the webhook log; per intent here). */
  async onGatewayEvent(ev: GatewayEvent) {
    if (ev.type === 'payment.captured') return this.capture(ev.gatewayOrderRef, ev);
    if (ev.type === 'payment.failed') return this.paymentFailed(ev.gatewayOrderRef, ev.failureReason ?? null);
    return { ignored: true };
  }

  /** The verify call (I1): ask the gateway, and treat a capture exactly like the webhook. */
  async verifyPayment(orderNo: string, customerId: string) {
    const o = await this.ownOrder(orderNo, customerId);
    const intent = await this.db.one<IntentRow>(
      `SELECT * FROM om.payment_intent WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [o.id],
    );
    if (!intent) throw AppError.notFound('Payment');
    const st = await this.gateway.fetchStatus(intent.gateway_order_ref);
    if (st.status === 'captured')
      await this.capture(intent.gateway_order_ref, {
        gatewayPaymentRef: st.gatewayPaymentRef,
        amount: st.amount,
      });
    return this.view(o.id);
  }

  /**
   * Lock on payment success (DQ 7.3, AC-35): reserve every line through INV. A line that cannot be reserved is
   * cancelled and refunded per policy, and the customer is told. A capture after the payment window revives the order.
   */
  async capture(gatewayOrderRef: string, p: { gatewayPaymentRef: string | null; amount: string }) {
    return this.db.tx(async () => {
      const intent = await this.db.one<IntentRow>(
        `SELECT * FROM om.payment_intent WHERE gateway_order_ref = $1 FOR UPDATE`,
        [gatewayOrderRef],
      );
      if (!intent) throw AppError.notFound('Payment intent', gatewayOrderRef);
      if (intent.status === 'captured') return { orderId: intent.order_id, duplicate: true };
      if (!Decimal.of(p.amount).eq(intent.amount))
        throw AppError.rule('OMS_AMOUNT_MISMATCH', 'Captured amount differs from the order total', {
          expected: Decimal.of(intent.amount).toFixed(2),
          captured: p.amount,
        });
      await updateRow(this.db, 'om.payment_intent', intent.id, {
        status: 'captured',
        capturedAt: new Date(),
        gatewayPaymentRef: p.gatewayPaymentRef,
      });
      const o = await this.core.lockOrder(intent.order_id);
      await updateRow(this.db, 'om.online_order', o.id, { paymentStatus: 'paid', paidAt: new Date() });
      o.payment_status = 'paid';
      const locs = (
        (await this.org.listLocations({ type: 'warehouse' })) as unknown as LocationInfo[]
      ).filter((l) => l.isOnlineFulfilment && l.status === 'active');
      const reserved: LineRow[] = [];
      const failed: LineRow[] = [];
      for (const l of await this.core.lines(o.id, true)) {
        if (l.status !== 'pending_payment') continue;
        const r = await this.reserveLine(l.id, l.sku_id, l.qty, locs);
        if (r) {
          await this.core.moveLine(l, 'pay', {
            reservationId: r.reservationId,
            fulfilmentLocationId: r.locationId,
          });
          reserved.push(l);
        } else {
          await this.core.moveLine(l, 'cancel');
          failed.push(l);
        }
      }
      await this.core.syncOrderStatus(o.id);
      await this.audit.record({
        action: 'state_change',
        subjectType: ORDER_SUBJECT,
        subjectId: o.id,
        after: { paid: true, reserved: reserved.length, unavailable: failed.length },
      });
      if (reserved.length) {
        await this.outbox.publish('om.order.paid', ORDER_SUBJECT, o.id, {
          orderId: o.id,
          orderNo: o.order_no,
          customerId: o.customer_id,
          amount: Decimal.of(intent.amount).toFixed(2),
          currency: o.currency,
          method: intent.method,
          gatewayPaymentRef: p.gatewayPaymentRef,
          lines: reserved.map((l) => ({
            orderLineId: l.id,
            skuId: l.sku_id,
            qty: l.qty,
            lineTotal: l.line_total,
            locationId: l.fulfilment_location_id,
          })),
        });
        await this.core.notify(o, TEMPLATES.confirmed, {
          total: Decimal.of(o.order_total).toFixed(2),
          note: failed.length
            ? `${failed.length} item(s) sold out before payment and will be refunded.`
            : 'We will tell you when it ships.',
        });
      }
      if (failed.length)
        await this.core.cancelAndRefund({
          order: o,
          lines: failed,
          reasonCode: 'STOCK_UNAVAIL',
          initiatedBy: 'system_stock_unavailable',
        });
      await this.core.syncOrderStatus(o.id);
      if (reserved.length) await this.fulfilments.fulfil(o.id);
      return { orderId: o.id, reserved: reserved.length, cancelled: failed.length };
    });
  }

  /** Reserve at the online-fulfilment warehouse with the most free stock; null when none has enough. */
  private async reserveLine(
    lineId: string,
    skuId: string,
    qty: number,
    locs: LocationInfo[],
    prefer?: string | null,
  ) {
    const free: { id: string; free: number }[] = [];
    for (const l of locs) free.push({ id: l.id, free: (await this.stock.onHand(skuId, l.id)).free });
    const order = free
      .filter((f) => f.free >= qty)
      .sort((a, b) => (a.id === prefer ? -1 : b.id === prefer ? 1 : b.free - a.free));
    for (const loc of order) {
      try {
        // [ASM] An online order line holds its stock until dispatch or cancellation (no expiry).
        const r = (await this.stock.reserve({
          skuId,
          locationId: loc.id,
          qty,
          sourceType: LINE_SOURCE,
          sourceId: lineId,
          expiresAt: null,
        })) as { id: string };
        return { reservationId: r.id, locationId: loc.id };
      } catch (e) {
        if (!(e instanceof AppError && e.code === 'INV_INSUFFICIENT_STOCK')) throw e;
      }
    }
    return null;
  }

  private async paymentFailed(gatewayOrderRef: string, reason: string | null) {
    return this.db.tx(async () => {
      const intent = await this.db.one<IntentRow>(
        `SELECT * FROM om.payment_intent WHERE gateway_order_ref = $1 FOR UPDATE`,
        [gatewayOrderRef],
      );
      if (!intent) throw AppError.notFound('Payment intent', gatewayOrderRef);
      if (intent.status === 'captured' || intent.status === 'failed')
        return { orderId: intent.order_id, duplicate: true };
      await updateRow(this.db, 'om.payment_intent', intent.id, { status: 'failed', failureReason: reason });
      const o = await this.core.lockOrder(intent.order_id);
      if (o.status === 'pending_payment')
        await this.core.moveOrder(o, 'payment_failed', { paymentStatus: 'failed' });
      return { orderId: o.id, status: o.status };
    });
  }

  /** Job: orders unpaid past the window ask the gateway once more, then fail (§6.8 payment-timeout race). */
  async expireUnpaid(): Promise<number> {
    const due = await this.db.query<{ gateway_order_ref: string }>(
      `SELECT i.gateway_order_ref FROM om.online_order o JOIN om.payment_intent i ON i.order_id = o.id AND i.status = 'created'
       WHERE o.status = 'pending_payment' AND o.payment_due_at < now() ORDER BY o.payment_due_at LIMIT 200`,
    );
    let n = 0;
    for (const d of due) {
      try {
        const st = await this.gateway.fetchStatus(d.gateway_order_ref);
        if (st.status === 'captured') await this.capture(d.gateway_order_ref, st);
        else await this.paymentFailed(d.gateway_order_ref, 'payment window expired');
        n++;
      } catch (e) {
        this.log.warn(
          `payment timeout ${d.gateway_order_ref}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    return n;
  }

  // =====================================================================================================
  // customer changes (until packed, DQ 7.8, AC-36)
  // =====================================================================================================
  private async ownOrder(orderNo: string, customerId: string) {
    const o = await this.db.one<OrderRow>(`SELECT * FROM om.online_order WHERE order_no = $1`, [orderNo]);
    if (!o || o.customer_id !== customerId) throw AppError.notFound('Order', orderNo);
    return o;
  }

  private async changeableLine(o: OrderRow, lineId: string) {
    const l = await this.db.one<LineRow>(
      `SELECT * FROM om.order_line WHERE id = $1 AND order_id = $2 FOR UPDATE`,
      [lineId, o.id],
    );
    if (!l) throw AppError.notFound('Order line', lineId);
    if (!CHANGEABLE.includes(l.status)) {
      if (['packed', 'shipped', 'delivered', 'returned'].includes(l.status))
        throw AppError.conflict(
          'OMS_LINE_ALREADY_PACKED',
          'The line is already packed and can no longer change',
        );
      throw AppError.conflict('OMS_LINE_NOT_CHANGEABLE', `The line is ${l.status}`);
    }
    return l;
  }

  async cancelLine(orderNo: string, lineId: string, customerId: string, note?: string) {
    const o = await this.ownOrder(orderNo, customerId);
    return this.cancelLines(o.id, [lineId], { initiatedBy: 'customer', reasonCode: 'CUSTOMER', note });
  }

  /** Cancel lines before packing: reservation released, pick tasks cancelled, refund per policy (OD-09). */
  async cancelLines(
    orderId: string,
    lineIds: string[],
    v: { initiatedBy: 'customer' | 'ops'; reasonCode: string; note?: string | null },
  ) {
    return this.db.tx(async () => {
      const o = await this.core.lockOrder(orderId);
      const lines: LineRow[] = [];
      for (const id of [...new Set(lineIds)]) {
        const l = await this.changeableLine(o, id);
        await this.fulfilments.detachLine(l.id);
        if (l.reservation_id) await this.stock.release(l.reservation_id);
        await this.core.moveLine(l, 'cancel');
        await insertRow(
          this.db,
          'om.order_line_change',
          {
            orderLineId: l.id,
            changeType: 'cancel',
            fromSkuId: l.sku_id,
            requestedByCustomer: v.initiatedBy === 'customer',
            byUserId: RequestContext.userId(),
          },
          { standard: false },
        );
        lines.push(l);
      }
      await this.core.syncOrderStatus(o.id);
      const refund = await this.core.cancelAndRefund({ order: o, lines, ...v });
      return { order: await this.view(o.id), ...refund };
    });
  }

  /**
   * Size change (§6.8): same style colour and same price; the new SKU is reserved and the old reservation released
   * in one transaction, otherwise the line stays as it was (409 OMS_SIZE_UNAVAILABLE).
   */
  async changeSize(orderNo: string, lineId: string, customerId: string, v: z.infer<typeof S.ChangeSizeIn>) {
    return this.db.tx(async () => {
      const o = await this.ownOrder(orderNo, customerId);
      await this.core.lockOrder(o.id);
      const l = await this.changeableLine(o, lineId);
      const [sc] = await this.styles.styleColourInfo([l.style_colour_id]);
      const target = sc?.skus.find((k) => (v.toSkuId ? k.id === v.toSkuId : k.skuCode === v.toSkuCode));
      if (!target)
        throw AppError.rule('OMS_SIZE_NOT_IN_COLOUR', 'The new size must be of the same style and colour');
      if (target.id === l.sku_id)
        throw AppError.badRequest('OMS_SAME_SIZE', 'The line already has this size');
      const q = await this.sellability.assertSellable(target.id, new Date(), { member: o.is_member_priced });
      if (!Decimal.of(q.price).eq(l.unit_price))
        throw AppError.rule('OMS_PRICE_DIFFERS', 'The new size has a different price', {
          current: Decimal.of(l.unit_price).toFixed(2),
          newPrice: q.price,
        });
      await this.fulfilments.detachLine(l.id);
      // INV keeps one active reservation per order line: release then reserve inside this transaction, so a failed
      // reservation rolls the release back and the original size stays reserved.
      if (l.reservation_id) await this.stock.release(l.reservation_id);
      const locs = (
        (await this.org.listLocations({ type: 'warehouse' })) as unknown as LocationInfo[]
      ).filter((x) => x.isOnlineFulfilment && x.status === 'active');
      const r = await this.reserveLine(l.id, target.id, l.qty, locs, l.fulfilment_location_id);
      if (!r) throw AppError.conflict('OMS_SIZE_UNAVAILABLE', `Size ${target.sizeCode} is not available`);
      const fromSku = l.sku_id;
      if (LineMachine.can(l.status, 'reallocate'))
        await this.core.moveLine(l, 'reallocate', {
          skuId: target.id,
          reservationId: r.reservationId,
          fulfilmentLocationId: r.locationId,
          taxRatePct: q.taxRatePct,
        });
      await insertRow(
        this.db,
        'om.order_line_change',
        {
          orderLineId: l.id,
          changeType: 'size_change',
          fromSkuId: fromSku,
          toSkuId: target.id,
          requestedByCustomer: true,
        },
        { standard: false },
      );
      await this.outbox.publish('om.order_line.size_changed', 'om.order_line', l.id, {
        orderId: o.id,
        orderNo: o.order_no,
        orderLineId: l.id,
        fromSkuId: fromSku,
        toSkuId: target.id,
        qty: l.qty,
        locationId: r.locationId,
      });
      await this.core.syncOrderStatus(o.id);
      await this.fulfilments.fulfil(o.id, { lineIds: [l.id] });
      return this.view(o.id);
    });
  }

  // =====================================================================================================
  // views
  // =====================================================================================================
  async view(id: string) {
    const o = await this.db.one<OrderRow & Record<string, unknown>>(
      `SELECT * FROM om.online_order WHERE id = $1`,
      [id],
    );
    if (!o) throw AppError.notFound('Order', id);
    const lines = await this.db.query(
      `SELECT l.*, k.sku_code FROM om.order_line l JOIN pim.sku k ON k.id = l.sku_id WHERE l.order_id = $1 ORDER BY l.line_no`,
      [id],
    );
    const fuls = await this.fulfilments.forOrder(id);
    const cancellations = await this.db.query(
      `SELECT c.id, c.order_line_ids, r.code AS reason_code, c.initiated_by, c.refund_method, c.refund_amount, c.refund_status, c.created_at
       FROM om.cancellation c JOIN org.reason_code r ON r.id = c.reason_code_id WHERE c.order_id = $1 ORDER BY c.created_at`,
      [id],
    );
    return {
      ...toApi(o),
      lines: toApiAll<{ status: string }>(lines).map((l) => ({
        ...l,
        canCancel: CHANGEABLE.includes(l.status as LineRow['status']),
        canChangeSize: CHANGEABLE.includes(l.status as LineRow['status']),
      })),
      fulfilments: fuls.map((f) => toApi(f)),
      cancellations: toApiAll(cancellations),
    };
  }

  async myOrders(customerId: string) {
    return toApiAll(
      await this.db.query(
        `SELECT id, order_no, status, payment_status, order_total, currency, placed_at FROM om.online_order
         WHERE customer_id = $1 ORDER BY placed_at DESC LIMIT 100`,
        [customerId],
      ),
    );
  }

  async myOrder(orderNo: string, customerId: string) {
    return this.view((await this.ownOrder(orderNo, customerId)).id);
  }

  async me(customerId: string) {
    const r = await this.customers.row(customerId);
    return {
      customer: this.customers.view(r, true),
      membership: await this.loyalty.summary(customerId).catch(() => null),
      consents: await this.customers.currentConsents(customerId),
    };
  }

  /** `/commerce/me/consents` (spec §8.2): the customer's current consent per channel and purpose. */
  async myConsents(customerId: string) {
    await this.customers.row(customerId);
    return this.customers.currentConsents(customerId);
  }

  /** The customer changes their own consents on the web store; CRM keeps the append-only history (source `web`). */
  async updateMyConsents(customerId: string, v: z.infer<typeof S.MyConsentsIn>) {
    return this.customers.recordConsents(customerId, v.consents, v.consentTextVersion, 'web');
  }

  async list(q: z.infer<typeof S.OrderListQuery>) {
    const p: unknown[] = [];
    const where = ['TRUE'];
    if (q.status) where.push(`status = $${p.push(q.status)}`);
    if (q.orderNo) where.push(`order_no = $${p.push(q.orderNo)}`);
    if (q.notShipped) where.push(`status IN ('confirmed','partially_cancelled','partially_shipped')`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT id, order_no, customer_id, status, payment_status, items_total, shipping_charge, order_total, refunded_total,
           is_guest_checkout, placed_at, paid_at FROM om.online_order WHERE ${where.join(' AND ')}
         ORDER BY placed_at DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }

  /** The morning number (DQ 11.1): paid orders with lines not yet shipped. */
  async notShippedReport() {
    const r = await this.db.query(
      `SELECT o.order_no, o.status, o.paid_at, count(l.*)::int AS open_lines, sum(l.qty)::int AS open_units
       FROM om.online_order o JOIN om.order_line l ON l.order_id = o.id
       WHERE o.payment_status IN ('paid','partially_refunded') AND l.status IN ('confirmed','allocated','picked','packed')
       GROUP BY o.id ORDER BY o.paid_at`,
    );
    return { count: r.length, orders: toApiAll(r) };
  }

  async cancellationReasons() {
    return toApiAll(
      await this.db.query(
        `SELECT r.code AS reason_code, c.initiated_by, count(*)::int AS cancellations,
           sum(cardinality(c.order_line_ids))::int AS lines, sum(c.refund_amount)::text AS refunded
         FROM om.cancellation c JOIN org.reason_code r ON r.id = c.reason_code_id GROUP BY 1, 2 ORDER BY 3 DESC`,
      ),
    );
  }

  /** Sales by channel from the OMS side: online orders paid per day (POS has its own figure). */
  async salesByChannel() {
    return toApiAll(
      await this.db.query(
        `SELECT 'online' AS channel, (paid_at AT TIME ZONE 'Asia/Kolkata')::date AS business_date, count(*)::int AS orders,
           sum(order_total - refunded_total)::text AS net_sales
         FROM om.online_order WHERE paid_at IS NOT NULL GROUP BY 2 ORDER BY 2 DESC LIMIT 400`,
      ),
    );
  }

  // =====================================================================================================
  // returns and exchanges: public API for RTN (spec §6.9 W9) [additive]
  // =====================================================================================================
  /**
   * An order and its lines with the delivery facts RTN needs for a return: the live fulfilment of each line (the
   * document CRM earned on), its warehouse and delivery time. `customerId` limits it to the customer's own order.
   */
  async returnable(ref: { orderId?: string; orderNo?: string }, customerId?: string) {
    const o = await this.db.one<OrderRow>(
      ref.orderId
        ? `SELECT * FROM om.online_order WHERE id = $1`
        : `SELECT * FROM om.online_order WHERE order_no = $1`,
      [ref.orderId ?? ref.orderNo],
    );
    if (!o || (customerId && o.customer_id !== customerId))
      throw AppError.notFound('Order', ref.orderNo ?? ref.orderId);
    const lines = await this.db.query(
      `SELECT l.id, l.line_no, l.sku_id, l.style_colour_id, l.qty, l.unit_price, l.tax_rate_pct, l.tax_amount, l.line_total,
              l.points_allocated_value, l.status, f.id AS fulfilment_id, f.fulfilment_no, f.location_id AS fulfilment_location_id,
              f.delivered_at
       FROM om.order_line l
       LEFT JOIN LATERAL (
         SELECT f.* FROM om.fulfilment_line fl JOIN om.fulfilment f ON f.id = fl.fulfilment_id
         WHERE fl.order_line_id = l.id AND fl.status = 'active' AND f.status <> 'cancelled'
         ORDER BY f.created_at DESC LIMIT 1) f ON true
       WHERE l.order_id = $1 ORDER BY l.line_no`,
      [o.id],
    );
    return {
      order: {
        id: o.id,
        orderNo: o.order_no,
        customerId: o.customer_id,
        status: o.status,
        isMemberPriced: o.is_member_priced,
        currency: o.currency,
      },
      lines: toApiAll<{
        id: string;
        lineNo: number;
        skuId: string;
        styleColourId: string;
        qty: number;
        unitPrice: string;
        taxRatePct: string;
        taxAmount: string;
        lineTotal: string;
        pointsAllocatedValue: string;
        status: LineRow['status'];
        fulfilmentId: string | null;
        fulfilmentNo: string | null;
        fulfilmentLocationId: string | null;
        deliveredAt: Date | null;
      }>(lines),
    };
  }

  /** RTN completed the return of these lines: shipped / delivered → returned, and the order follows. */
  async markLinesReturned(orderId: string, lineIds: string[]) {
    return this.db.tx(async () => {
      await this.core.lockOrder(orderId);
      for (const id of [...new Set(lineIds)]) {
        const l = await this.db.one<LineRow>(
          `SELECT * FROM om.order_line WHERE id = $1 AND order_id = $2 FOR UPDATE`,
          [id, orderId],
        );
        if (!l) throw AppError.notFound('Order line', id);
        if (l.status !== 'returned') await this.core.moveLine(l, 'return');
      }
      return this.core.syncOrderStatus(orderId);
    });
  }

  /**
   * Online exchange (§4.13 b, §6.9): a replacement order with no payment, at the original price, held until RTN
   * releases it. "On hold" = the lines stay unpaid and unreserved, so nothing can be fulfilled or shipped (AC-33).
   * The new SKU must be of the original line's style colour and sell at the same price (§4.13 c).
   */
  async createExchangeOrder(v: {
    originalOrderId: string;
    lines: { originalLineId: string; skuId: string; qty: number }[];
    reference: string;
  }) {
    return this.db.tx(async () => {
      const src = (await this.core.lockOrder(v.originalOrderId)) as OrderRow & Record<string, unknown>;
      const orig = (await this.core.lines(src.id)) as (LineRow & { mrp: string | null })[];
      const priced: {
        l: LineRow & { mrp: string | null };
        skuId: string;
        qty: number;
        taxRatePct: string;
      }[] = [];
      for (const x of v.lines) {
        const l = orig.find((o) => o.id === x.originalLineId);
        if (!l) throw AppError.notFound('Order line', x.originalLineId);
        const [sc] = await this.styles.styleColourInfo([l.style_colour_id]);
        if (!sc?.skus.some((k) => k.id === x.skuId))
          throw AppError.rule(
            'OMS_EXCHANGE_NOT_IN_COLOUR',
            'The replacement must be of the same style and colour',
          );
        const q = await this.sellability.assertSellable(x.skuId, new Date(), {
          member: src.is_member_priced,
        });
        if (!Decimal.of(q.price).eq(l.unit_price))
          throw AppError.rule('OMS_PRICE_DIFFERS', 'The replacement sells at a different price', {
            original: Decimal.of(l.unit_price).toFixed(2),
            replacement: q.price,
          });
        priced.push({ l, skuId: x.skuId, qty: x.qty, taxRatePct: q.taxRatePct });
      }
      const totals = priced.map((p) => Decimal.of(p.l.unit_price).mul(p.qty));
      const items = Decimal.sum(totals);
      const tax = Decimal.sum(priced.map((p, i) => includedTax(totals[i]!, p.taxRatePct)));
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('om.order_seq')::text AS n`);
      const o = await insertRow<OrderRow>(this.db, 'om.online_order', {
        orderNo: `ENZ-${seq!.n.padStart(8, '0')}`,
        customerId: src.customer_id,
        isGuestCheckout: false,
        contactPhone: src.contact_phone,
        contactEmail: src.contact_email,
        shipToName: src.ship_to_name,
        shipToLine1: src.ship_to_line1,
        shipToLine2: src.ship_to_line2,
        shipToCity: src.ship_to_city,
        shipToStateCode: src.ship_to_state_code,
        shipToPostalCode: src.ship_to_postal_code,
        shipToCountryCode: src.ship_to_country_code,
        placeOfSupplyState: src.place_of_supply_state,
        isMemberPriced: src.is_member_priced,
        itemsTotal: items.toFixed(4),
        // [ASM] An exchange ships free.
        shippingCharge: '0',
        taxTotal: tax.toFixed(4),
        orderTotal: items.toFixed(4),
        // No payment intent exists, so the payment-timeout job never touches it; RTN releases or cancels it.
        paymentDueAt: new Date(Date.now() + 365 * 86_400_000),
      });
      let n = 0;
      for (const [i, p] of priced.entries())
        await insertRow(this.db, 'om.order_line', {
          orderId: o.id,
          lineNo: ++n,
          skuId: p.skuId,
          styleColourId: p.l.style_colour_id,
          qty: p.qty,
          unitPrice: p.l.unit_price,
          mrp: p.l.mrp,
          taxRatePct: p.taxRatePct,
          taxAmount: includedTax(totals[i]!, p.taxRatePct).toFixed(4),
          lineTotal: totals[i]!.toFixed(4),
        });
      await this.audit.record({
        action: 'create',
        subjectType: ORDER_SUBJECT,
        subjectId: o.id,
        after: {
          orderNo: o.order_no,
          exchangeFor: src.order_no,
          reference: v.reference,
          total: items.toFixed(2),
          onHold: true,
        },
      });
      return { orderId: o.id, orderNo: o.order_no, total: items.toFixed(2) };
    });
  }

  /**
   * Release a held exchange order once RTN has received and inspected the return (AC-33): it counts as paid by the
   * returned goods, stock is reserved like at capture (AC-35: a line that cannot be reserved is cancelled and
   * refunded per policy), and the order goes to the warehouse.
   */
  async releaseExchangeOrder(orderId: string, by: { returnNo?: string; locationId?: string | null } = {}) {
    return this.db.tx(async () => {
      const o = await this.core.lockOrder(orderId);
      if (o.payment_status !== 'pending' || o.status !== 'pending_payment')
        return { orderId, duplicate: true, reserved: 0, cancelled: 0 };
      if (await this.db.one(`SELECT 1 FROM om.payment_intent WHERE order_id = $1 LIMIT 1`, [o.id]))
        throw AppError.rule('OMS_NOT_AN_EXCHANGE', 'Only a held exchange order can be released');
      await updateRow(this.db, 'om.online_order', o.id, { paymentStatus: 'paid', paidAt: new Date() });
      o.payment_status = 'paid';
      const locs = (
        (await this.org.listLocations({ type: 'warehouse' })) as unknown as LocationInfo[]
      ).filter((l) => l.isOnlineFulfilment && l.status === 'active');
      const reserved: LineRow[] = [];
      const failed: LineRow[] = [];
      for (const l of await this.core.lines(o.id, true)) {
        if (l.status !== 'pending_payment') continue;
        const r = await this.reserveLine(l.id, l.sku_id, l.qty, locs);
        if (r) {
          await this.core.moveLine(l, 'pay', {
            reservationId: r.reservationId,
            fulfilmentLocationId: r.locationId,
          });
          reserved.push(l);
        } else {
          await this.core.moveLine(l, 'cancel');
          failed.push(l);
        }
      }
      await this.core.syncOrderStatus(o.id);
      await this.audit.record({
        action: 'state_change',
        subjectType: ORDER_SUBJECT,
        subjectId: o.id,
        after: { exchangeReleased: true, reserved: reserved.length, unavailable: failed.length },
      });
      // §6.9: the returned goods pay for the replacement. FIN books the value as the order's advance (from exchange
      // clearing, which the return's credit note fed); the invoice at dispatch and any refund of an unavailable line
      // then release it as for a gateway-paid order. Published before that refund, as at capture.
      await this.outbox.publish('om.order.paid', ORDER_SUBJECT, o.id, {
        orderId: o.id,
        orderNo: o.order_no,
        customerId: o.customer_id,
        amount: Decimal.of(o.order_total).toFixed(2),
        currency: o.currency,
        method: null,
        settlement: 'exchange',
        exchangeReturnNo: by.returnNo ?? null,
        // FIN posts in the entity of this location when no line was reserved.
        locationId: reserved[0]?.fulfilment_location_id ?? by.locationId ?? null,
        lines: reserved.map((l) => ({
          orderLineId: l.id,
          skuId: l.sku_id,
          qty: l.qty,
          lineTotal: l.line_total,
          locationId: l.fulfilment_location_id ?? null,
        })),
      });
      if (reserved.length)
        await this.core.notify(o, TEMPLATES.confirmed, {
          total: Decimal.of(o.order_total).toFixed(2),
          note: 'Your exchange is on its way to the warehouse.',
        });
      if (failed.length)
        await this.core.cancelAndRefund({
          order: o,
          lines: failed,
          reasonCode: 'STOCK_UNAVAIL',
          initiatedBy: 'system_stock_unavailable',
        });
      await this.core.syncOrderStatus(o.id);
      if (reserved.length) await this.fulfilments.fulfil(o.id);
      return { orderId: o.id, duplicate: false, reserved: reserved.length, cancelled: failed.length };
    });
  }

  /** Cancel a held exchange order (the return was rejected or cancelled): nothing was paid, nothing is refunded. */
  async cancelExchangeOrder(orderId: string, note: string) {
    return this.db.tx(async () => {
      const o = await this.core.lockOrder(orderId);
      if (o.status !== 'pending_payment' || o.payment_status !== 'pending')
        return { orderId, duplicate: true };
      const lines = (await this.core.lines(o.id, true)).filter((l) => l.status === 'pending_payment');
      for (const l of lines) await this.core.moveLine(l, 'cancel');
      await this.core.syncOrderStatus(o.id);
      await this.core.cancelAndRefund({ order: o, lines, reasonCode: 'OPS', note, initiatedBy: 'ops' });
      return { orderId, duplicate: false };
    });
  }

  /** The return messages of AC-38 ("return received", "refund issued") on the customer's channel. */
  async notifyReturn(
    orderId: string,
    kind: 'returnReceived' | 'refundIssued',
    vars: Record<string, string | number> = {},
  ) {
    const o = await this.db.one<OrderRow>(`SELECT * FROM om.online_order WHERE id = $1`, [orderId]);
    if (!o) throw AppError.notFound('Order', orderId);
    await this.core.notify(o, TEMPLATES[kind], vars);
  }
}
