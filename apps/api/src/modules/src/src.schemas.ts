import { z } from 'zod';

const code = (max: number) =>
  z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9-]*$/)
    .max(max);
const decimal = z.union([z.string().regex(/^\d+(\.\d+)?$/), z.number().nonnegative()]).transform(String);
const positive = z
  .union([z.string().regex(/^\d+(\.\d+)?$/), z.number().positive()])
  .transform(String)
  .refine((v) => Number(v) > 0, 'must be greater than 0');
const date = z.iso.date();
const SourcingModel = z.enum(['enzi_supplies_fabric', 'factory_sources_fabric']);

// ---------- payment terms ----------
export const PaymentTermIn = z.object({
  code: code(20),
  description: z.string().min(1).max(200),
  lines: z
    .array(
      z.object({
        percent: positive,
        trigger: z.enum(['po_date', 'ex_factory', 'bl_date', 'receipt', 'invoice_date']),
        daysAfter: z.number().int().min(0).max(720).default(0),
      }),
    )
    .min(1),
});

// ---------- suppliers ----------
export const SupplierIn = z.object({
  supplierCode: code(20),
  legalName: z.string().trim().min(1).max(200),
  supplierType: z.enum([
    'factory',
    'mill',
    'trim_supplier',
    'forwarder',
    'carrier',
    'customs_broker',
    'courier',
    'service',
  ]),
  countryCode: z.string().length(2).toUpperCase(),
  currency: z.string().length(3).toUpperCase(),
  paymentTermId: z.uuid().optional(),
  taxId: z.string().max(40).optional(),
  defaultIncoterm: z.string().max(10).optional(),
  sourcingModelDefault: SourcingModel.optional(),
  email: z.email().optional(),
});
export const SupplierPatch = SupplierIn.omit({ supplierCode: true })
  .partial()
  .extend({ status: z.enum(['prospect', 'approved', 'blocked', 'inactive']).optional() });

export const SiteIn = z.object({
  name: z.string().min(1).max(200),
  addressLine1: z.string().max(200).optional(),
  addressLine2: z.string().max(200).optional(),
  city: z.string().max(100).optional(),
  postalCode: z.string().max(12).optional(),
  countryCode: z.string().length(2).toUpperCase(),
  /** Create an org location of type supplier_site so the site can hold ENZI-owned materials. */
  holdsMaterials: z.object({ legalEntityId: z.uuid(), locationCode: code(20) }).optional(),
});

export const ContactIn = z.object({
  name: z.string().min(1).max(120),
  email: z.email().optional(),
  phone: z.string().max(30).optional(),
  role: z.string().max(60).optional(),
  isPrimary: z.boolean().default(false),
});

export const SourcingModelIn = z.object({ styleId: z.uuid(), sourcingModel: SourcingModel });

export const BankAccountIn = z
  .object({
    bankName: z.string().min(1).max(120),
    accountName: z.string().max(200).optional(),
    accountNo: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9 -]{4,40}$/),
    swiftBic: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/)
      .optional(),
    iban: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{2}[0-9]{2}[A-Z0-9 ]{8,34}$/)
      .optional(),
    currency: z.string().length(3).toUpperCase(),
  })
  .strict();

// ---------- contracts ----------
export const ContractIn = z
  .object({
    supplierId: z.uuid(),
    contractNo: code(40),
    startDate: date,
    endDate: date,
    ownerUserId: z.uuid(),
    penaltyBasis: z.enum(['per_day', 'per_week', 'none']).default('none'),
    penaltyRatePct: decimal.optional(),
    penaltyCapPct: decimal.optional(),
    graceDays: z.number().int().min(0).max(365).default(0),
    qualityClauses: z.string().max(4000).optional(),
    termsFileId: z.uuid().optional(),
  })
  .refine((v) => v.endDate >= v.startDate, 'endDate must be on or after startDate')
  .refine((v) => v.penaltyBasis === 'none' || v.penaltyRatePct !== undefined, 'penaltyRatePct is required');
export const ContractPatch = z.object({
  endDate: date.optional(),
  ownerUserId: z.uuid().optional(),
  penaltyBasis: z.enum(['per_day', 'per_week', 'none']).optional(),
  penaltyRatePct: decimal.optional(),
  penaltyCapPct: decimal.optional(),
  graceDays: z.number().int().min(0).max(365).optional(),
  qualityClauses: z.string().max(4000).optional(),
  termsFileId: z.uuid().optional(),
});
export const ContractListQuery = z.object({
  supplierId: z.uuid().optional(),
  status: z.enum(['draft', 'active', 'expired', 'terminated']).optional(),
  expiringWithinDays: z.coerce.number().int().min(0).max(3650).optional(),
});

// ---------- purchase orders ----------
/** Finished goods: one entry per style colour with quantities per size (size matrix, UI-07). */
export const MatrixLineIn = z.object({
  styleColourId: z.uuid(),
  unitPrice: decimal,
  exFactoryDate: date.optional(),
  sizes: z
    .array(
      z
        .object({ sizeId: z.uuid().optional(), skuId: z.uuid().optional(), qty: positive })
        .refine((s) => s.sizeId || s.skuId, 'sizeId or skuId is required'),
    )
    .min(1),
});
export const MaterialLineIn = z.object({
  materialId: z.uuid(),
  qty: positive,
  uom: z.string().max(10).toUpperCase(),
  unitPrice: decimal,
  exFactoryDate: date.optional(),
  description: z.string().max(200).optional(),
});
export const ServiceLineIn = z.object({
  description: z.string().min(1).max(200),
  qty: positive,
  uom: z.string().max(10).toUpperCase().default('PCS'),
  unitPrice: decimal,
});
export const LinesIn = z.object({
  matrix: z.array(MatrixLineIn).default([]),
  materials: z.array(MaterialLineIn).default([]),
  services: z.array(ServiceLineIn).default([]),
  /** Required after approval: amendments carry a reason (po_change domain). */
  reasonCode: z.string().max(20).optional(),
  note: z.string().max(2000).optional(),
});

export const PoIn = z.object({
  poType: z.enum(['finished_goods', 'material', 'service']),
  supplierId: z.uuid(),
  legalEntityId: z.uuid().optional(),
  contractId: z.uuid().optional(),
  currency: z.string().length(3).toUpperCase().optional(),
  incoterm: z.string().max(10).optional(),
  shipToLocationId: z.uuid(),
  paymentTermId: z.uuid().optional(),
  poDate: date.optional(),
  exFactoryDate: date.optional(),
  graceDays: z.number().int().min(0).max(365).optional(),
  qtyTolerancePct: decimal.optional(),
  sourcingModel: z.enum(['enzi_supplies_fabric', 'factory_sources_fabric']).optional(),
  notes: z.string().max(4000).optional(),
  ...LinesIn.omit({ reasonCode: true, note: true }).shape,
});
export const PoPatch = PoIn.pick({
  contractId: true,
  incoterm: true,
  shipToLocationId: true,
  paymentTermId: true,
  exFactoryDate: true,
  graceDays: true,
  qtyTolerancePct: true,
  sourcingModel: true,
  notes: true,
  currency: true,
}).partial();

export const LinePatch = z
  .object({
    qtyOrdered: positive.optional(),
    exFactoryDate: date.optional(),
    unitPrice: decimal.optional(),
  })
  .strict();

export const AmendIn = z.object({
  reasonCode: z.string().min(1).max(20),
  note: z.string().max(2000).optional(),
  exFactoryDate: date.optional(),
  lines: z
    .array(
      z
        .object({ poLineId: z.uuid(), qtyOrdered: positive.optional(), exFactoryDate: date.optional() })
        .strict(),
    )
    .default([]),
});

export const PriceChangeIn = z
  .object({
    poLineId: z.uuid().optional(),
    styleColourId: z.uuid().optional(),
    unitPrice: decimal,
    reasonCode: z.string().min(1).max(20).default('NEGOTIATION'),
    note: z.string().max(2000).optional(),
  })
  .refine((v) => v.poLineId || v.styleColourId, 'poLineId or styleColourId is required');

export const CancelIn = z.object({
  reasonCode: z.string().min(1).max(20),
  note: z.string().max(2000).optional(),
});

export const PoListQuery = z.object({
  status: z.string().optional(),
  supplierId: z.uuid().optional(),
  poType: z.enum(['finished_goods', 'material', 'service']).optional(),
  search: z.string().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export const LegacyPoIn = PoIn.extend({
  /** The number already used with the supplier; a series number is assigned when omitted. */
  legacyPoNo: code(30).optional(),
  status: z.enum(['approved', 'issued', 'in_production']).default('issued'),
});
