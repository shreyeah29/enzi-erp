/**
 * Response shapes of the Commerce API (apps/api/src/modules/oms/catalogue.service.ts, order.service.ts and
 * crm/loyalty.service.ts). Money is a decimal string in INR.
 */

export interface SizeOption {
  skuId: string;
  skuCode: string;
  sizeCode: string;
  styleColourId: string;
  price: string | null;
  mrp: string | null;
  priceList: string | null;
  /** Online availability after the safety buffer (AC-34): 0 means sold out. */
  available: number;
  inStock: boolean;
}

export interface Colourway {
  styleColourId: string;
  code: string;
  colourCode: string;
  colourName: string;
  sizes: SizeOption[];
}

export interface StyleView {
  styleCode: string;
  name: string;
  description: string | null;
  gender: string;
  category: string;
  comfortTech: { code: string; name: string }[];
  memberPriced: boolean;
  colourways: Colourway[];
}

export interface CartLine {
  skuId: string;
  skuCode: string;
  styleColourId: string;
  qty: number;
  unitPrice: string;
  mrp: string | null;
  taxRatePct: string;
  lineTotal: string;
  available: number;
  inStock: boolean;
}

export interface Cart {
  cartToken: string;
  status: 'open' | 'checked_out' | 'expired';
  expiresAt: string;
  memberPriced: boolean;
  lines: CartLine[];
  itemsTotal: string;
  shippingCharge: string;
  total: string;
  currency: string;
}

export interface PaymentMethods {
  gateway: string;
  methods: string[];
  cashOnDelivery: boolean;
}

export interface OtpChallenge {
  challengeId: string;
  expiresAt: string;
}

export interface CustomerToken {
  customerToken: string;
  expiresIn: number;
}

export type LineStatus =
  | 'pending_payment'
  | 'confirmed'
  | 'allocated'
  | 'picked'
  | 'packed'
  | 'shipped'
  | 'delivered'
  | 'cancelled'
  | 'returned';

export interface OrderLine {
  id: string;
  lineNo: number;
  skuId: string;
  skuCode: string;
  styleColourId: string;
  qty: number;
  unitPrice: string;
  lineTotal: string;
  status: LineStatus;
  canCancel: boolean;
  canChangeSize: boolean;
}

export interface Order {
  id: string;
  orderNo: string;
  status: string;
  paymentStatus: 'pending' | 'paid' | 'partially_refunded' | 'refunded' | 'failed';
  itemsTotal: string;
  shippingCharge: string;
  orderTotal: string;
  refundedTotal?: string;
  currency?: string;
  placedAt?: string;
  shipToName: string;
  shipToLine1: string;
  shipToLine2: string | null;
  shipToCity: string;
  shipToPostalCode: string;
  lines: OrderLine[];
  fulfilments: {
    id: string;
    status: string;
    awbNo?: string | null;
    courierCode?: string | null;
    trackingUrl?: string | null;
  }[];
  cancellations: {
    id: string;
    refundMethod: string | null;
    refundAmount: string | null;
    refundStatus: string;
  }[];
}

export interface OrderSummary {
  id: string;
  orderNo: string;
  status: string;
  paymentStatus: string;
  orderTotal: string;
  currency: string;
  placedAt: string;
}

export interface CheckoutResult extends CustomerToken {
  order: Order;
  payment: {
    gateway: string;
    gatewayOrderRef: string;
    amount: string;
    method: string;
    checkoutParams: Record<string, unknown>;
  };
  customer: { created: boolean; guest: boolean };
}

export interface Consent {
  channel: 'whatsapp' | 'email' | 'sms';
  purpose: 'transactional' | 'marketing';
  granted: boolean;
  capturedAt?: string;
}

export interface MemberSummary {
  membership: {
    id: string;
    memberNo: string;
    tierCode: string;
    tierName: string;
    isFoundingMember: boolean;
    joinedAt: string;
    status: string;
  } | null;
  points: {
    points: number;
    redeemValuePerPoint: string;
    expiringSoon: { expiresAt: string; points: number }[];
  } | null;
  offers: { code: string; offerType: string; validTo: string }[];
}

export interface Me {
  customer: {
    id: string;
    customerNo: string;
    phone: string | null;
    firstName: string | null;
    lastName: string | null;
    email: string | null;
    preferredChannel: string | null;
  };
  membership: MemberSummary | null;
  consents: Consent[];
}

export interface Address {
  name: string;
  line1: string;
  line2?: string;
  city: string;
  stateCode: string;
  postalCode: string;
}
