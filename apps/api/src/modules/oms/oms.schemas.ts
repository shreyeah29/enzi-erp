import { z } from 'zod';
import { PAYMENT_METHODS } from './ports.js';

/** E.164, or a 10-digit Indian mobile number (same rule as CRM). */
export const Phone = z
  .string()
  .trim()
  .regex(/^(\+[1-9]\d{6,14}|[6-9]\d{9})$/, 'phone must be E.164 (+919812345678) or a 10-digit Indian mobile');

const Qty = z.number().int().min(1).max(20);

export const CatalogueQuery = z.object({
  search: z.string().max(60).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(48),
});
export const AvailabilityQuery = z.object({
  skuIds: z
    .string()
    .transform((s) => s.split(',').filter(Boolean))
    .pipe(z.array(z.uuid()).min(1).max(200)),
});

export const OtpRequestIn = z.object({
  phone: Phone,
  purpose: z.enum(['customer_login', 'guest_checkout']).default('customer_login'),
});
export const ConsentIn = z.object({
  channel: z.enum(['whatsapp', 'email', 'sms']),
  purpose: z.enum(['transactional', 'marketing']),
  granted: z.boolean(),
});
const Profile = {
  firstName: z.string().trim().min(1).max(80).optional(),
  lastName: z.string().trim().max(80).optional(),
  email: z.email().max(200).optional(),
  preferredChannel: z.enum(['whatsapp', 'email']).optional(),
  consents: z.array(ConsentIn).default([]),
  consentTextVersion: z.string().min(1).max(40).default('v1'),
};
export const OtpVerifyIn = z.object({
  phone: Phone,
  challengeId: z.uuid(),
  code: z.string().regex(/^\d{6}$/),
  ...Profile,
});

export const CartIn = z.object({
  lines: z
    .array(z.object({ skuId: z.uuid(), qty: Qty }))
    .max(50)
    .default([]),
});
export const CartLineIn = z.object({ skuId: z.uuid(), qty: z.number().int().min(0).max(20) });

export const Address = z.object({
  name: z.string().trim().min(1).max(120),
  line1: z.string().trim().min(1).max(200),
  line2: z.string().trim().max(200).optional(),
  city: z.string().trim().min(1).max(100),
  stateCode: z.string().regex(/^\d{2}$/, 'two-digit GST state code'),
  postalCode: z.string().regex(/^[1-9]\d{5}$/, 'six-digit Indian pin code'),
});

export const CheckoutIn = z.object({
  cartToken: z.string().min(16).max(64),
  shipTo: Address,
  /** Only prepaid methods exist; `cod` fails validation (AC-39). */
  paymentMethod: z.enum(PAYMENT_METHODS),
  email: z.email().max(200).optional(),
  /** Guest checkout: the phone verified with a `guest_checkout` OTP. Omitted when signed in. */
  guest: z
    .object({ phone: Phone, challengeId: z.uuid(), code: z.string().regex(/^\d{6}$/), ...Profile })
    .optional(),
});

export const CancelLineIn = z.object({ note: z.string().max(500).optional() });
/** §8.3: `{"toSkuCode": "ENZ-M-TEE-014-BLK-L"}`; `toSkuId` is accepted too. */
export const ChangeSizeIn = z
  .object({ toSkuCode: z.string().min(1).max(40).optional(), toSkuId: z.uuid().optional() })
  .refine((v) => v.toSkuCode || v.toSkuId, 'toSkuCode or toSkuId is required');

export const OrderListQuery = z.object({
  status: z.string().max(30).optional(),
  orderNo: z.string().max(30).optional(),
  notShipped: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export const AdminCancelIn = z.object({
  lineIds: z.array(z.uuid()).min(1),
  reasonCode: z.string().min(1).max(20).default('OPS'),
  note: z.string().max(500).optional(),
});
export const FulfilmentCreateIn = z.object({
  orderId: z.uuid(),
  /** Lines to ship; default every confirmed line at the location that holds its stock (partial shipment, DQ 7.7). */
  lineIds: z.array(z.uuid()).optional(),
  createPickList: z.boolean().default(true),
});
export const FulfilmentListQuery = z.object({
  status: z.string().max(30).optional(),
  orderId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export const ManualDeliveryEventIn = z.object({
  status: z.enum(['in_transit', 'out_for_delivery', 'delivered', 'delivery_failed', 'rto_initiated']),
  reason: z.string().max(200).optional(),
});
export const ShippingRuleIn = z.object({
  orderValueBelow: z.string().regex(/^\d+(\.\d{1,4})?$/),
  charge: z.string().regex(/^\d+(\.\d{1,4})?$/),
});
/** `PUT /commerce/me/consents`: the customer's own consent choices (CRM consent model, spec §5 `crm.consent`). */
export const MyConsentsIn = z.object({
  consents: z
    .array(
      z.object({
        channel: z.enum(['whatsapp', 'email', 'sms']),
        purpose: z.enum(['transactional', 'marketing']),
        granted: z.boolean(),
      }),
    )
    .min(1),
  consentTextVersion: z.string().min(1).max(40).default('v1'),
});
