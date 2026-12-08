import { z } from 'zod';
import { STOCK_STATUSES } from './stock-math.js';

const Qty = z.union([z.string().regex(/^-?\d+(\.\d{1,3})?$/), z.number()]).transform(String);
const IntQty = z.coerce.number().int();
const csvUuids = z
  .string()
  .transform((s) => s.split(',').filter(Boolean))
  .pipe(z.array(z.uuid()).min(1).max(200));

export const StockQuery = z.object({
  skuId: z.uuid().optional(),
  materialId: z.uuid().optional(),
  styleId: z.uuid().optional(),
  locationId: z.uuid().optional(),
  status: z.enum(STOCK_STATUSES).optional(),
  ownerLegalEntityId: z.uuid().optional(),
  includeZero: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(2000).default(500),
});

export const GroupEnquiryQuery = z
  .object({ sku: z.uuid().optional(), barcode: z.string().min(1).max(50).optional() })
  .refine((v) => v.sku || v.barcode, 'sku or barcode is required');

export const OnlineAvailabilityQuery = z.object({ skus: csvUuids });

export const ItemCostQuery = z.object({ legalEntityId: z.uuid().optional() });

export const MovementQuery = z.object({
  skuId: z.uuid().optional(),
  materialId: z.uuid().optional(),
  locationId: z.uuid().optional(),
  sourceType: z.string().optional(),
  sourceId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});

export const StatusChangeIn = z
  .object({
    skuId: z.uuid().optional(),
    materialId: z.uuid().optional(),
    locationId: z.uuid(),
    binId: z.uuid().optional(),
    toBinId: z.uuid().optional(),
    fromStatus: z.enum(['available', 'quarantine', 'damaged']),
    toStatus: z.enum(['available', 'quarantine', 'damaged']),
    qty: Qty,
    reasonCode: z.string().min(1).max(20).optional(),
    note: z.string().max(2000).optional(),
  })
  .refine((v) => !!v.skuId !== !!v.materialId, 'exactly one of skuId / materialId')
  .refine((v) => v.fromStatus !== v.toStatus, 'fromStatus and toStatus must differ');

export const BinIn = z.object({
  locationId: z.uuid(),
  code: z
    .string()
    .min(1)
    .max(30)
    .regex(/^[A-Z0-9][A-Z0-9-]*$/),
  zone: z.string().max(20).optional(),
  rack: z.string().max(20).optional(),
  level: z.string().max(20).optional(),
  position: z.string().max(20).optional(),
  binType: z.enum([
    'pick',
    'reserve',
    'quarantine',
    'damaged',
    'returns',
    'dispatch',
    'store_floor',
    'store_backroom',
  ]),
});
export const BinPatch = z.object({
  status: z.enum(['active', 'blocked']).optional(),
  zone: z.string().max(20).nullish(),
  rack: z.string().max(20).nullish(),
  level: z.string().max(20).nullish(),
  position: z.string().max(20).nullish(),
});

export const AvailabilityRuleIn = z
  .object({
    scopeType: z.enum(['global', 'category', 'style', 'sku']),
    scopeId: z.uuid().nullish(),
    onlineBufferQty: z.number().int().min(0).max(1000),
    validFrom: z.iso.datetime({ offset: true }).optional(),
  })
  .refine((v) => (v.scopeType === 'global') === !v.scopeId, 'scopeId is required except for global');

// ---------- transfers ----------
export const TransferIn = z.object({
  fromLocationId: z.uuid(),
  toLocationId: z.uuid(),
  transferType: z.enum([
    'replenishment',
    'opening_allocation',
    'store_to_store',
    'return_to_warehouse',
    'rto_return',
  ]),
  sourceType: z.string().max(60).optional(),
  sourceId: z.uuid().optional(),
  plannedDispatchDate: z.iso.date().optional(),
  note: z.string().max(2000).optional(),
  lines: z
    .array(z.object({ skuId: z.uuid(), qty: IntQty.pipe(z.number().positive()) }))
    .min(1)
    .max(2000),
});
export type TransferIn = z.infer<typeof TransferIn>;

export const DispatchIn = z.object({
  lines: z.array(z.object({ skuId: z.uuid(), qty: IntQty.pipe(z.number().min(0)) })).optional(),
});

const ScanLine = z
  .object({
    skuId: z.uuid().optional(),
    barcode: z.string().min(1).max(50).optional(),
    qty: IntQty.pipe(z.number().min(0)).default(1),
  })
  .refine((v) => v.skuId || v.barcode, 'skuId or barcode is required');
export const ReceiveIn = z.object({ scans: z.array(ScanLine).max(10000) });

export const ResolveVarianceIn = z.object({
  reasonCode: z.string().min(1).max(20),
  note: z.string().min(1).max(2000),
});

export const TransferListQuery = z.object({
  status: z.string().optional(),
  locationId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

// ---------- counts ----------
export const CountPlanIn = z
  .object({
    locationId: z.uuid(),
    countType: z.enum(['section_weekly', 'full_quarterly', 'bin_cycle', 'adhoc']),
    scope: z
      .object({
        categoryIds: z.array(z.uuid()).max(200).optional(),
        binIds: z.array(z.uuid()).max(500).optional(),
      })
      .default({}),
    scheduledOn: z.iso.date(),
  })
  .superRefine((v, ctx) => {
    const has = (v.scope.categoryIds?.length ?? 0) + (v.scope.binIds?.length ?? 0) > 0;
    if (v.countType === 'section_weekly' && !has)
      ctx.addIssue({
        code: 'custom',
        message: 'A section count needs categoryIds or binIds',
        path: ['scope'],
      });
    if (v.countType === 'bin_cycle' && !v.scope.binIds?.length)
      ctx.addIssue({ code: 'custom', message: 'A bin cycle count needs binIds', path: ['scope'] });
    if (v.countType === 'full_quarterly' && has)
      ctx.addIssue({ code: 'custom', message: 'A full count covers the whole location', path: ['scope'] });
  });

const CountEntry = z
  .object({
    lineId: z.uuid().optional(),
    skuId: z.uuid().optional(),
    barcode: z.string().min(1).max(50).optional(),
    binId: z.uuid().optional(),
    countedQty: IntQty.pipe(z.number().min(0)),
  })
  .refine((v) => v.lineId || v.skuId || v.barcode, 'lineId, skuId or barcode is required');
export const CountEntryIn = z.object({ lines: z.array(CountEntry).max(10000) });
export const SubmitCountsIn = z.object({ lines: z.array(CountEntry).max(10000).default([]) });
export const RecountIn = z.object({ lineIds: z.array(z.uuid()).min(1) });
export const ReviewIn = z.object({ note: z.string().max(2000).optional() });

export const CountListQuery = z.object({
  status: z.string().optional(),
  locationId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

// ---------- adjustments ----------
export const AdjustmentIn = z.object({
  locationId: z.uuid(),
  reasonCode: z.string().min(1).max(20),
  note: z.string().max(2000).optional(),
  lines: z
    .array(
      z
        .object({
          skuId: z.uuid().optional(),
          materialId: z.uuid().optional(),
          binId: z.uuid().optional(),
          stockStatus: z.enum(['available', 'quarantine', 'damaged']).default('available'),
          qtyDelta: Qty,
          /** Only on OPENING_STOCK adjustments, where it is required: the cut-over unit cost (migration 0031). */
          unitCost: z
            .union([z.string().regex(/^\d+(\.\d{1,4})?$/), z.number().nonnegative()])
            .transform(String)
            .optional(),
          note: z.string().max(2000).optional(),
        })
        .refine((v) => !!v.skuId !== !!v.materialId, 'exactly one of skuId / materialId')
        .refine((v) => Number(v.qtyDelta) !== 0, 'qtyDelta must not be zero'),
    )
    .min(1)
    .max(1000),
});
export type AdjustmentIn = z.infer<typeof AdjustmentIn>;

export const DecisionIn = z.object({ comment: z.string().max(2000).optional() });
export const RejectIn = z.object({ comment: z.string().min(1).max(2000) });

export const AdjustmentListQuery = z.object({
  status: z.string().optional(),
  locationId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

// ---------- ENZI Store (`/store/*`, spec §8.2 POS row "transfers/incoming, adjustment-requests") ----------
export const StoreLocationQuery = z.object({
  locationId: z.uuid(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** A store adjustment request: lines by scanned barcode (or SKU id), signed whole-unit quantity changes. */
export const StoreAdjustmentIn = z
  .object({
    locationId: z.uuid(),
    reasonCode: z.string().min(1).max(20),
    note: z.string().max(2000).optional(),
    lines: z
      .array(
        z
          .object({
            skuId: z.uuid().optional(),
            barcode: z.string().min(1).max(50).optional(),
            stockStatus: z.enum(['available', 'damaged']).default('available'),
            qtyDelta: IntQty.refine((v) => v !== 0, 'qtyDelta must not be zero'),
            note: z.string().max(2000).optional(),
          })
          .strict()
          .refine((v) => !!v.skuId !== !!v.barcode, 'exactly one of skuId / barcode'),
      )
      .min(1)
      .max(500),
  })
  .strict();
