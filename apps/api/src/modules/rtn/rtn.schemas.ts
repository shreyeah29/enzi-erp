import { z } from 'zod';

export const ReturnLineIn = z.object({
  orderLineId: z.uuid(),
  qty: z.number().int().positive(),
  reasonCode: z.string().min(1).max(20),
  /** Online exchange: the SKU wanted instead (same style colour, same price). Omitted = refund to store credit. */
  exchangeSkuId: z.uuid().optional(),
});

/** Online return request (§6.9). There is no refund-method choice: refunds are store credit only (DQ 9.6). */
export const ReturnRequestIn = z.object({
  lines: z.array(ReturnLineIn).min(1).max(100),
  /** OD-41 condition: unworn, with tags. */
  unwornWithTags: z.boolean(),
  pickupMethod: z.enum(['courier', 'self_ship']).default('courier'),
  note: z.string().max(2000).optional(),
});

export const AdminReturnIn = ReturnRequestIn.extend({ orderNo: z.string().min(1).max(30) });

export const RejectIn = z.object({ note: z.string().min(1).max(2000) });
export const ApproveIn = z.object({ note: z.string().max(2000).optional() });

export const PickupIn = z.object({ status: z.enum(['picked_up', 'in_transit', 'delivered']) });

export const InspectIn = z.object({
  lines: z
    .array(
      z.object({
        lineId: z.uuid(),
        outcome: z.enum(['resaleable', 'damaged', 'rejected']),
        note: z.string().max(1000).optional(),
      }),
    )
    .min(1)
    .max(100),
});

export const ReturnListQuery = z.object({
  status: z.string().optional(),
  channel: z.enum(['store', 'online']).optional(),
  customerId: z.uuid().optional(),
  locationId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const ReportQuery = z.object({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});

export const SettingPatch = z.object({
  value: z.union([z.number().int().positive(), z.boolean(), z.null()]),
});
export const SETTING_KEYS = [
  'return_window_days',
  'require_unworn_with_tags',
  'store_credit_validity_days',
] as const;
