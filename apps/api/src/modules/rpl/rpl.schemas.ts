import { z } from 'zod';

const Int0 = z.coerce.number().int().min(0).max(1_000_000);
const SizeCode = z.string().min(1).max(20);

// ---------- stock norms (DQ 9.1, OD-40: quantity grid input) ----------
const NormValues = z
  .object({ minQty: Int0, maxQty: Int0 })
  .refine((v) => v.minQty <= v.maxQty, { message: 'minQty must not exceed maxQty', path: ['minQty'] });

export const NormUpsertIn = z
  .object({
    locationIds: z.array(z.uuid()).min(1).max(100),
    validFrom: z.iso.date().optional(),
    /** Per SKU. */
    items: z
      .array(z.object({ skuId: z.uuid() }).and(NormValues))
      .max(5000)
      .default([]),
    /** Style × size grid: applies to every colourway of the style (or one colourway when styleColourId is given). */
    grids: z
      .array(
        z.object({
          styleId: z.uuid(),
          styleColourId: z.uuid().optional(),
          sizes: z
            .array(z.object({ sizeCode: SizeCode }).and(NormValues))
            .min(1)
            .max(60),
        }),
      )
      .max(500)
      .default([]),
  })
  .refine((v) => v.items.length + v.grids.length > 0, { message: 'items or grids is required' });
export type NormUpsertIn = z.infer<typeof NormUpsertIn>;

export const NormCopyIn = z.object({
  fromLocationId: z.uuid(),
  toLocationIds: z.array(z.uuid()).min(1).max(100),
  /** Replace norms the target already has for the same SKU (default: keep them). */
  overwrite: z.boolean().default(false),
});

export const NormQuery = z.object({
  locationId: z.uuid().optional(),
  skuId: z.uuid().optional(),
  styleId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
});

export const StoreSourceIn = z.object({ storeLocationId: z.uuid(), sourceLocationId: z.uuid() });

// ---------- opening allocation plans (DQ 6.5) ----------
export const PlanContent = z.object({
  lines: z
    .array(z.object({ skuId: z.uuid(), qty: z.coerce.number().int().positive() }))
    .max(5000)
    .default([]),
  /** Quantities per style colour × size. */
  grids: z
    .array(
      z.object({
        styleColourId: z.uuid(),
        sizes: z
          .array(z.object({ sizeCode: SizeCode, qty: Int0 }))
          .min(1)
          .max(60),
      }),
    )
    .max(500)
    .default([]),
  /** Size curve (percent per size) × total units per style colour. */
  curves: z
    .array(
      z.object({
        styleColourId: z.uuid(),
        totalUnits: z.coerce.number().int().positive().max(1_000_000),
        curve: z
          .array(z.object({ sizeCode: SizeCode, pct: z.coerce.number().min(0).max(100) }))
          .min(1)
          .max(60),
      }),
    )
    .max(500)
    .default([]),
});
export type PlanContent = z.infer<typeof PlanContent>;

export const PlanIn = PlanContent.extend({
  planType: z.enum(['new_store', 'new_drop']).default('new_store'),
  locationId: z.uuid(),
  /** Defaults to the store's supply source. */
  sourceLocationId: z.uuid().optional(),
  seasonId: z.uuid().optional(),
  dropReleaseId: z.uuid().optional(),
  demandBasisNote: z.string().max(4000).optional(),
});
export type PlanIn = z.infer<typeof PlanIn>;

export const PlanListQuery = z.object({
  status: z.enum(['draft', 'approved', 'converted', 'cancelled']).optional(),
  locationId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

// ---------- replenishment runs (DQ 9.1-9.3) ----------
export const RunIn = z.object({
  sourceLocationId: z.uuid(),
  /** Stores to include; default = every store supplied by the source that has norms. */
  locationIds: z.array(z.uuid()).min(1).max(200).optional(),
  rankingWindowDays: z.coerce.number().int().min(1).max(365).optional(),
  note: z.string().max(2000).optional(),
});
export type RunIn = z.infer<typeof RunIn>;

export const RunListQuery = z.object({
  status: z.enum(['proposed', 'approved', 'converted', 'discarded']).optional(),
  sourceLocationId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const RunLineQuery = z.object({
  locationId: z.uuid().optional(),
  shortageOnly: z.coerce.boolean().optional(),
});

export const RunLinesPatch = z.object({
  lines: z
    .array(z.object({ lineId: z.uuid(), approvedQty: Int0 }))
    .min(1)
    .max(20000),
});

export const DiscardIn = z.object({ note: z.string().max(2000).optional() });

// ---------- sales history ----------
export const SalesHistoryIn = z.object({
  sourceType: z.string().min(1).max(60).default('import'),
  rows: z
    .array(
      z.object({
        locationId: z.uuid(),
        skuId: z.uuid(),
        businessDate: z.iso.date(),
        qty: z.coerce.number().int(),
        sourceRef: z.string().min(1).max(120),
      }),
    )
    .min(1)
    .max(20000),
});

export const BelowMinQuery = z.object({
  locationId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
});

export const SimilarQuery = z.object({
  sku: z.uuid(),
  location: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
