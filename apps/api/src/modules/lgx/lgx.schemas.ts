import { z } from 'zod';
import { CHARGE_TYPES, DOC_TYPES } from './lgx.rules.js';

const date = z.iso.date();
const money = z
  .union([z.string().regex(/^\d+(\.\d{1,4})?$/), z.number().nonnegative()])
  .transform((v) => String(v));
const weight = z
  .union([z.string().regex(/^\d+(\.\d{1,3})?$/), z.number().positive()])
  .transform((v) => String(v))
  .refine((v) => Number(v) > 0, 'must be greater than zero');
const currency = z.string().trim().toUpperCase().length(3);
const text = (max: number) => z.string().trim().min(1).max(max);

export const LineIn = z.object({
  poLineId: z.uuid(),
  qty: z.number().int().positive(),
  cartons: z.number().int().nonnegative().optional(),
  /** Defaults to SKU unit weight × qty [OWN DQ 5.6]. */
  grossWeightKg: weight.optional(),
  netWeightKg: weight.optional(),
});
export type LineIn = z.infer<typeof LineIn>;
export const LinesIn = z.object({ lines: z.array(LineIn).min(1).max(500) });
export const LinePatch = z
  .object({
    qty: z.number().int().positive(),
    cartons: z.number().int().nonnegative().nullable(),
    grossWeightKg: weight.nullable(),
    netWeightKg: weight.nullable(),
  })
  .partial();

export const ShipmentIn = z.object({
  mode: z.enum(['sea', 'air', 'courier']),
  isUrgent: z.boolean().default(false),
  originCountry: z.string().trim().toUpperCase().length(2).optional(),
  originPort: text(60).optional(),
  destinationPort: text(60).optional(),
  destinationLocationId: z.uuid(),
  /** Virtual in-transit location; defaults to the importer's active in-transit location. */
  inTransitLocationId: z.uuid().optional(),
  forwarderSupplierId: z.uuid().optional(),
  carrierSupplierId: z.uuid().optional(),
  customsBrokerSupplierId: z.uuid().optional(),
  blAwbNo: text(60).optional(),
  etd: date.optional(),
  eta: date.optional(),
  /** Buyer (SG). Defaults to the legal entity of the first PO. */
  buyerLegalEntityId: z.uuid().optional(),
  /** Importer (IN). Defaults to the destination location's legal entity. */
  importerLegalEntityId: z.uuid().optional(),
  notes: z.string().max(2000).optional(),
  lines: z.array(LineIn).max(500).default([]),
});
export type ShipmentIn = z.infer<typeof ShipmentIn>;

export const ShipmentPatch = z
  .object({
    mode: z.enum(['sea', 'air', 'courier']),
    isUrgent: z.boolean(),
    originCountry: z.string().trim().toUpperCase().length(2).nullable(),
    originPort: text(60).nullable(),
    destinationPort: text(60).nullable(),
    forwarderSupplierId: z.uuid().nullable(),
    carrierSupplierId: z.uuid().nullable(),
    customsBrokerSupplierId: z.uuid().nullable(),
    blAwbNo: text(60).nullable(),
    etd: date.nullable(),
    eta: date.nullable(),
    cartons: z.number().int().nonnegative().nullable(),
    notes: z.string().max(2000).nullable(),
  })
  .partial();

export const ShipmentListQuery = z.object({
  status: z.string().optional(),
  inTransit: z.coerce.boolean().optional(),
  late: z.coerce.boolean().optional(),
  poId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const BookIn = z.object({
  bookingRef: text(60).optional(),
  etd: date.optional(),
  eta: date.optional(),
});
export const DepartIn = z.object({
  atd: date.optional(),
  blAwbNo: text(60).optional(),
  eta: date.optional(),
});
export const ArriveIn = z.object({ ata: date.optional() });
export const CancelIn = z.object({ note: text(500) });

export const DocumentIn = z.object({
  docType: z.enum(DOC_TYPES),
  docNo: text(60),
  docDate: date,
  fileId: z.uuid(),
  note: z.string().max(500).optional(),
});

export const EventIn = z.object({
  eventCode: z.enum([
    'booked',
    'cargo_ready',
    'gate_in',
    'departed',
    'transshipment',
    'delayed',
    'arrived',
    'customs_filed',
    'customs_hold',
    'customs_cleared',
    'out_for_delivery',
    'delivered',
    'other',
  ]),
  eventAt: z.iso.datetime({ offset: true }),
  locationText: text(120).optional(),
  note: z.string().max(1000).optional(),
  /** A revised ETA from the forwarder updates the shipment ETA. */
  revisedEta: date.optional(),
});

export const CustomsEntryIn = z.object({
  billOfEntryNo: text(40),
  beDate: date,
  portCode: text(20),
  assessableValueInr: money,
  customsFxRate: money.optional(),
  bcdAmount: money.default('0'),
  swsAmount: money.default('0'),
  igstAmount: money.default('0'),
  otherDutyAmount: money.default('0'),
  /** [ASM OD-31] import IGST is recoverable by default. */
  igstRecoverable: z.boolean().default(true),
  dutyPaidOn: date.optional(),
});
export type CustomsEntryIn = z.infer<typeof CustomsEntryIn>;

export const ClearIn = z.object({ clearedOn: date.optional() });

export const ChargeIn = z.object({
  chargeType: z.enum(CHARGE_TYPES),
  amount: money,
  currency,
  chargeDate: date.optional(),
  payerLegalEntityId: z.uuid().optional(),
  supplierId: z.uuid().optional(),
  supplierInvoiceId: z.uuid().optional(),
  allocationBasis: z.enum(['weight', 'value', 'qty']).optional(),
  isRecoverableTax: z.boolean().optional(),
  status: z.enum(['estimated', 'actual', 'waived']).default('actual'),
  waiveNote: text(500).optional(),
  note: z.string().max(500).optional(),
});
export type ChargeIn = z.infer<typeof ChargeIn>;
export const ChargePatch = z
  .object({
    amount: money,
    currency,
    chargeDate: date,
    payerLegalEntityId: z.uuid(),
    supplierId: z.uuid().nullable(),
    supplierInvoiceId: z.uuid().nullable(),
    allocationBasis: z.enum(['weight', 'value', 'qty']),
    isRecoverableTax: z.boolean(),
    status: z.enum(['estimated', 'actual']),
    note: z.string().max(500).nullable(),
  })
  .partial();
export const WaiveIn = z.object({ note: text(500) });

export const TransferPriceRuleIn = z.object({
  sellerLegalEntityId: z.uuid().nullable().default(null),
  buyerLegalEntityId: z.uuid().nullable().default(null),
  method: z.literal('cost_plus').default('cost_plus'),
  markupPct: money,
  invoiceCurrency: currency.nullable().default(null),
  effectiveFrom: date,
  note: z.string().max(500).optional(),
});

export const DiscrepancyIn = z.object({
  shipmentLineId: z.uuid(),
  discrepancyType: z.enum(['short', 'damaged', 'excess']),
  qty: z.number().int().positive(),
  note: z.string().max(1000).optional(),
});
export const PhotoIn = z.object({ fileId: z.uuid(), caption: z.string().max(300).optional() });
export const ClaimIn = z.object({
  carrierClaimNo: text(60),
  claimAmount: money,
  claimCurrency: currency,
  note: z.string().max(1000).optional(),
});
export const SettleIn = z.object({ settledAmount: money, note: text(1000) });
export const ResolveIn = z.object({ note: text(1000) });
export const DiscrepancyListQuery = z.object({
  status: z.enum(['open', 'claimed', 'settled', 'written_off', 'supplier_credit', 'active']).optional(),
  shipmentId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/** What WMS reports against a shipment (§6.4). `qtyReceived` counts every unit, `qtyDamaged` is part of it. */
export const ReceiptIn = z.object({
  sourceType: text(60).default('wms.receipt'),
  sourceId: z.uuid(),
  /** True when this receipt completes the shipment: discrepancies are raised and the shipment moves to received. */
  complete: z.boolean().default(true),
  lines: z
    .array(
      z.object({
        shipmentLineId: z.uuid().optional(),
        poLineId: z.uuid().optional(),
        skuId: z.uuid().optional(),
        qtyReceived: z.number().int().nonnegative(),
        qtyDamaged: z.number().int().nonnegative().default(0),
      }),
    )
    .max(1000),
});
export type ReceiptIn = z.infer<typeof ReceiptIn>;
