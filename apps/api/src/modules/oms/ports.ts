import { createHmac, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ENV, type Env } from '../../platform/config/env.js';
import {
  type RawBodyReq,
  signedPayload,
  signWebhook,
  verifyWebhook,
} from '../../platform/http/webhook-signature.js';

// =======================================================================================================
// Payment gateway (spec §9.1 PaymentGatewayPort, I1). Provider not chosen: OD-22.
// =======================================================================================================
export const PAYMENT_GATEWAY = Symbol('OMS_PAYMENT_GATEWAY');

/** Prepaid methods only: there is no COD (spec §4.12 (c), AC-39). */
export const PAYMENT_METHODS = ['upi', 'card', 'netbanking', 'wallet'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export interface GatewayPaymentStatus {
  gatewayOrderRef: string;
  status: 'created' | 'authorized' | 'captured' | 'failed';
  gatewayPaymentRef: string | null;
  amount: string;
  method: PaymentMethod | null;
}

/** A verified, normalised webhook from the gateway. */
export interface GatewayEvent {
  eventId: string;
  type: 'payment.captured' | 'payment.failed' | 'refund.processed' | 'other';
  gatewayOrderRef: string;
  gatewayPaymentRef: string | null;
  amount: string;
  method: PaymentMethod | null;
  failureReason?: string | null;
}

export interface PaymentGatewayPort {
  readonly name: string;
  /** Create the gateway order; returns the parameters the storefront hands to the hosted checkout. */
  createOrder(v: {
    receipt: string;
    amount: string;
    currency: string;
    method: PaymentMethod;
  }): Promise<{ gatewayOrderRef: string; checkoutParams: Record<string, unknown> }>;
  /** The verify call (I1): the gateway's view of a payment. */
  fetchStatus(gatewayOrderRef: string): Promise<GatewayPaymentStatus>;
  refund(v: { gatewayPaymentRef: string; amount: string }): Promise<{ refundRef: string }>;
  /**
   * Signature check and normalisation of an inbound webhook. Returns null when the signature is invalid or outside
   * the replay window. `rawBody` is the exact request body when the HTTP layer kept it.
   */
  parseWebhook(body: unknown, signature: string | undefined, rawBody?: RawBodyReq): GatewayEvent | null;
}

/**
 * Local gateway used until OD-22 is decided, and in tests. It keeps its orders in memory, signs webhooks with
 * HMAC-SHA256 over the JSON body, and lets tests drive the customer's payment (`pay`, `decline`).
 * [ASM] The signature covers JSON.stringify(body); a real adapter verifies the provider's raw-body signature.
 */
@Injectable()
export class FakePaymentGateway implements PaymentGatewayPort {
  readonly name = 'fake';
  private readonly secret: string;
  private readonly orders = new Map<
    string,
    {
      amount: string;
      method: PaymentMethod;
      status: GatewayPaymentStatus['status'];
      paymentRef: string | null;
    }
  >();
  readonly refunds: { gatewayPaymentRef: string; amount: string; refundRef: string }[] = [];

  constructor(@Inject(ENV) env: Env) {
    this.secret = createHmac('sha256', env.JWT_SECRET).update('oms.fake-gateway').digest('hex');
  }

  createOrder(v: { receipt: string; amount: string; currency: string; method: PaymentMethod }) {
    const ref = `fake_order_${randomBytes(8).toString('hex')}`;
    this.orders.set(ref, { amount: v.amount, method: v.method, status: 'created', paymentRef: null });
    return Promise.resolve({
      gatewayOrderRef: ref,
      checkoutParams: {
        gateway: this.name,
        orderRef: ref,
        amount: v.amount,
        currency: v.currency,
        method: v.method,
      },
    });
  }

  fetchStatus(gatewayOrderRef: string): Promise<GatewayPaymentStatus> {
    const o = this.orders.get(gatewayOrderRef);
    return Promise.resolve({
      gatewayOrderRef,
      status: o?.status ?? 'failed',
      gatewayPaymentRef: o?.paymentRef ?? null,
      amount: o?.amount ?? '0',
      method: o?.method ?? null,
    });
  }

  refund(v: { gatewayPaymentRef: string; amount: string }) {
    const refundRef = `fake_rfnd_${randomBytes(6).toString('hex')}`;
    this.refunds.push({ ...v, refundRef });
    return Promise.resolve({ refundRef });
  }

  /** `t=..,v1=..` over the timestamp and body (SECURITY_REVIEW M8). `at` defaults to now. */
  sign(body: unknown, at?: number): string {
    return signWebhook(this.secret, JSON.stringify(body), at);
  }

  parseWebhook(body: unknown, signature: string | undefined, req?: RawBodyReq): GatewayEvent | null {
    if (!verifyWebhook(this.secret, signedPayload(body, req), signature)) return null;
    const b = body as Record<string, unknown>;
    const t = String(b.event ?? '');
    return {
      eventId: String(b.id ?? ''),
      type: t === 'payment.captured' || t === 'payment.failed' || t === 'refund.processed' ? t : 'other',
      gatewayOrderRef: String(b.orderRef ?? ''),
      gatewayPaymentRef: b.paymentRef ? String(b.paymentRef) : null,
      amount: String(b.amount ?? '0'),
      method: (b.method as PaymentMethod | undefined) ?? null,
      failureReason: b.reason ? String(b.reason) : null,
    };
  }

  /** Test / sandbox helper: the customer pays; returns the signed webhook the gateway would send. */
  pay(gatewayOrderRef: string, amount?: string) {
    const o = this.orders.get(gatewayOrderRef);
    if (!o) throw new Error(`unknown gateway order ${gatewayOrderRef}`);
    o.status = 'captured';
    o.paymentRef = `fake_pay_${randomBytes(8).toString('hex')}`;
    const body = {
      id: `evt_${randomBytes(8).toString('hex')}`,
      event: 'payment.captured',
      orderRef: gatewayOrderRef,
      paymentRef: o.paymentRef,
      amount: amount ?? o.amount,
      method: o.method,
    };
    return { body, signature: this.sign(body) };
  }

  decline(gatewayOrderRef: string, reason = 'declined by bank') {
    const o = this.orders.get(gatewayOrderRef);
    if (o) o.status = 'failed';
    const body = {
      id: `evt_${randomBytes(8).toString('hex')}`,
      event: 'payment.failed',
      orderRef: gatewayOrderRef,
      amount: o?.amount ?? '0',
      reason,
    };
    return { body, signature: this.sign(body) };
  }
}

// =======================================================================================================
// Courier / aggregator (spec §9.1 CourierPort, I3). Provider not chosen: OD-24 (default: an aggregator).
// =======================================================================================================
export const COURIER = Symbol('OMS_COURIER');

export type CourierStatus =
  'in_transit' | 'out_for_delivery' | 'delivered' | 'delivery_failed' | 'rto_initiated';

export interface CourierEvent {
  eventId: string;
  awbNo: string;
  status: CourierStatus | 'other';
  at: Date;
  reason: string | null;
}

export interface CourierPort {
  readonly name: string;
  serviceable(postalCode: string): Promise<boolean>;
  book(v: {
    fulfilmentNo: string;
    fromLocationCode: string;
    toPostalCode: string;
    parcels: { packageId: string; weightKg: string | null }[];
  }): Promise<{ courierCode: string; awbNo: string; trackingUrl: string; parcelAwbs: string[] }>;
  parseWebhook(body: unknown, signature: string | undefined, rawBody?: RawBodyReq): CourierEvent | null;
}

/** Local courier: books sequential AWBs, signs tracking webhooks like FakePaymentGateway. */
@Injectable()
export class FakeCourier implements CourierPort {
  readonly name = 'fake';
  private readonly secret: string;
  /** Pin codes the fake treats as unserviceable (all-India otherwise). */
  readonly unserviceable = new Set<string>(['999999']);

  constructor(@Inject(ENV) env: Env) {
    this.secret = createHmac('sha256', env.JWT_SECRET).update('oms.fake-courier').digest('hex');
  }

  serviceable(postalCode: string) {
    return Promise.resolve(/^[1-9]\d{5}$/.test(postalCode) && !this.unserviceable.has(postalCode));
  }

  book(v: { fulfilmentNo: string; parcels: { packageId: string }[] }) {
    const base = `FK${Date.now().toString(36).toUpperCase()}${randomBytes(3).toString('hex').toUpperCase()}`;
    const parcelAwbs = v.parcels.map((_, i) => (i === 0 ? base : `${base}-${i + 1}`));
    return Promise.resolve({
      courierCode: 'FAKEAGG',
      awbNo: base,
      trackingUrl: `https://track.example.invalid/${base}`,
      parcelAwbs,
    });
  }

  sign(body: unknown, at?: number): string {
    return signWebhook(this.secret, JSON.stringify(body), at);
  }

  parseWebhook(body: unknown, signature: string | undefined, req?: RawBodyReq): CourierEvent | null {
    if (!verifyWebhook(this.secret, signedPayload(body, req), signature)) return null;
    const b = body as Record<string, unknown>;
    const s = String(b.status ?? '');
    const known: CourierStatus[] = [
      'in_transit',
      'out_for_delivery',
      'delivered',
      'delivery_failed',
      'rto_initiated',
    ];
    return {
      eventId: String(b.id ?? ''),
      awbNo: String(b.awb ?? ''),
      status: (known as string[]).includes(s) ? (s as CourierStatus) : 'other',
      at: b.at ? new Date(String(b.at)) : new Date(),
      reason: b.reason ? String(b.reason) : null,
    };
  }

  /** Test / sandbox helper: a signed tracking webhook. */
  event(awb: string, status: CourierStatus, reason?: string) {
    const body = {
      id: `trk_${randomBytes(8).toString('hex')}`,
      awb,
      status,
      at: new Date().toISOString(),
      ...(reason ? { reason } : {}),
    };
    return { body, signature: this.sign(body) };
  }
}
