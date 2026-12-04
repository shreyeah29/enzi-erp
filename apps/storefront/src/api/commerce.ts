import type { CommerceClient } from './client.js';
import type {
  Address,
  Cart,
  CheckoutResult,
  Consent,
  CustomerToken,
  Me,
  Order,
  OrderSummary,
  OtpChallenge,
  PaymentMethods,
  StyleView,
} from './types.js';

/** Prepaid methods only (spec §4.12 (c), AC-39). Anything else the API might list is never shown. */
export const PREPAID_METHODS = ['upi', 'card', 'netbanking', 'wallet'] as const;

export const METHOD_LABELS: Record<string, string> = {
  upi: 'UPI',
  card: 'Credit or debit card',
  netbanking: 'Net banking',
  wallet: 'Wallet',
};

export interface ProfileIn {
  firstName?: string;
  email?: string;
  consents?: Consent[];
}

/** Typed calls for every Commerce API route the storefront uses (spec §8.2 OMS `/api/v1/commerce`). */
export function commerceApi(c: CommerceClient) {
  const enc = encodeURIComponent;
  return {
    styles: (search?: string) => c.get<StyleView[]>('/catalogue/styles', { search, limit: '100' }),
    style: (code: string) => c.get<StyleView>(`/catalogue/styles/${enc(code)}`),
    availability: (skuIds: string[]) =>
      c.get<{ skuId: string; available: number; inStock: boolean }[]>('/availability', {
        skuIds: skuIds.join(','),
      }),
    paymentMethods: () => c.get<PaymentMethods>('/payment-methods'),

    requestOtp: (phone: string, purpose: 'customer_login' | 'guest_checkout') =>
      c.post<OtpChallenge>('/auth/otp/request', { phone, purpose }),
    verifyOtp: (v: { phone: string; challengeId: string; code: string } & ProfileIn) =>
      c.post<CustomerToken & { customerNo: string; created: boolean }>('/auth/otp/verify', v),

    createCart: (lines: { skuId: string; qty: number }[]) => c.post<Cart>('/cart', { lines }),
    cart: (token: string) => c.get<Cart>(`/cart/${enc(token)}`),
    setCartLine: (token: string, skuId: string, qty: number) =>
      c.post<Cart>(`/cart/${enc(token)}/lines`, { skuId, qty }),
    checkout: (v: {
      cartToken: string;
      shipTo: Address;
      paymentMethod: string;
      email?: string;
      guest?: { phone: string; challengeId: string; code: string } & ProfileIn;
    }) => c.post<CheckoutResult>('/checkout', v),

    me: () => c.get<Me>('/me'),
    myOrders: () => c.get<OrderSummary[]>('/me/orders'),
    myOrder: (orderNo: string) => c.get<Order>(`/me/orders/${enc(orderNo)}`),
    verifyPayment: (orderNo: string) => c.post<Order>(`/me/orders/${enc(orderNo)}/payment/verify`),
    cancelLine: (orderNo: string, lineId: string) =>
      c.post<{ order: Order }>(`/me/orders/${enc(orderNo)}/lines/${enc(lineId)}/cancel`, {}),
    changeSize: (orderNo: string, lineId: string, toSkuCode: string) =>
      c.post<Order>(`/me/orders/${enc(orderNo)}/lines/${enc(lineId)}/change-size`, { toSkuCode }),

    membershipOtp: (phone: string) => c.post<OtpChallenge>('/membership/otp', { phone }),
    enrol: (v: {
      phone: string;
      challengeId: string;
      code: string;
      firstName?: string;
      consents?: Consent[];
    }) => c.post<{ membership: unknown; points: unknown }>('/membership/enrol', v),
  };
}

export type CommerceApi = ReturnType<typeof commerceApi>;

/** What to do after checkout with the gateway's hosted-checkout parameters (spec §9.1 I1). */
export type GatewayStep = { kind: 'redirect'; url: string } | { kind: 'confirmed' } | { kind: 'pending' };

/**
 * A real gateway hands back a hosted-checkout URL to send the customer to. The local fake gateway (OD-22 not decided)
 * returns plain parameters with no URL: the order page then confirms payment through the verify call.
 */
export function gatewayStep(params: Record<string, unknown>, paymentStatus?: string): GatewayStep {
  const url = params.redirectUrl ?? params.checkoutUrl ?? params.paymentUrl;
  if (typeof url === 'string' && /^https?:\/\//.test(url)) return { kind: 'redirect', url };
  const st = typeof params.status === 'string' ? params.status : paymentStatus;
  if (st === 'captured' || st === 'paid') return { kind: 'confirmed' };
  return { kind: 'pending' };
}

/** `ENZ-M-TEE-014-BLK-L` → `ENZ-M-TEE-014`: a SKU code is style code, colour code and size code joined by `-`. */
export function styleCodeOfSku(skuCode: string): string {
  return skuCode.split('-').slice(0, -2).join('-');
}
