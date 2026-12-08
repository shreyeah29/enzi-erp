import { z } from 'zod';

const money = z
  .union([z.string().regex(/^\d+(\.\d{1,4})?$/), z.number().nonnegative()])
  .transform((v) => String(v));
const positiveMoney = money.refine((v) => Number(v) > 0, 'must be greater than zero');
const qty = positiveMoney;
const rate = z
  .union([z.string().regex(/^\d+(\.\d{1,8})?$/), z.number().positive()])
  .transform((v) => String(v))
  .refine((v) => Number(v) > 0, 'must be greater than zero');
const currency = z
  .string()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/);
const date = z.iso.date();

// ---------- ledger set-up ----------
export const SeedCoaIn = z.object({
  legalEntityId: z.uuid(),
  templateCode: z.string().max(20).default('STANDARD'),
  validFrom: date.default('2000-01-01'),
});

export const AccountIn = z.object({
  legalEntityId: z.uuid(),
  code: z
    .string()
    .trim()
    .regex(/^[A-Z0-9][A-Z0-9.-]{0,19}$/),
  name: z.string().trim().min(1).max(120),
  accountType: z.enum(['asset', 'liability', 'equity', 'income', 'expense']),
  isControl: z.boolean().default(false),
  currency: currency.nullish(),
});

export const AccountListQuery = z.object({ legalEntityId: z.uuid() });

export const PostingRuleIn = z.object({
  legalEntityId: z.uuid(),
  eventType: z.string().min(3).max(80),
  lineRole: z
    .string()
    .min(2)
    .max(40)
    .regex(/^[a-z_]+$/),
  side: z.enum(['debit', 'credit']),
  accountId: z.uuid(),
  dimensionMapping: z.record(z.string(), z.string()).default({}),
  validFrom: date,
});

export const PostingRuleQuery = z.object({ legalEntityId: z.uuid(), eventType: z.string().optional() });

export const BankAccountIn = z.object({
  legalEntityId: z.uuid(),
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9_-]{0,19}$/),
  bankName: z.string().trim().min(1).max(120),
  accountNoMasked: z.string().trim().min(4).max(30),
  currency,
  glAccountId: z.uuid().optional(),
  paymentFileFormat: z.string().max(30).default('generic_csv'),
});

// ---------- journals ----------
const Dimensions = {
  locationId: z.uuid().nullish(),
  channel: z.enum(['store', 'online', 'wholesale', 'other']).nullish(),
  seasonId: z.uuid().nullish(),
  supplierId: z.uuid().nullish(),
  customerId: z.uuid().nullish(),
  costCentre: z.string().max(30).nullish(),
};

export const ManualJournalIn = z.object({
  legalEntityId: z.uuid(),
  journalDate: date,
  narration: z.string().trim().min(3).max(500),
  currency: currency.optional(),
  fxRate: rate.optional(),
  lines: z
    .array(
      z
        .object({
          accountId: z.uuid(),
          debit: money.default('0'),
          credit: money.default('0'),
          memo: z.string().max(300).optional(),
          ...Dimensions,
        })
        .refine((l) => Number(l.debit) > 0 !== Number(l.credit) > 0, 'one of debit / credit must be > 0'),
    )
    .min(2)
    .max(200),
});

export const ReverseIn = z.object({
  reason: z.string().trim().min(3).max(300),
  reversalDate: date.optional(),
});

export const JournalListQuery = z.object({
  legalEntityId: z.uuid(),
  from: date.optional(),
  to: date.optional(),
  sourceType: z.string().optional(),
  sourceId: z.uuid().optional(),
  status: z.enum(['pending_approval', 'posted', 'reversed', 'rejected']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

// ---------- AP ----------
export const SupplierInvoiceLineIn = z.object({
  description: z.string().trim().min(1).max(300),
  qty,
  unitPrice: money,
  poLineId: z.uuid().nullish(),
  receiptId: z.uuid().nullish(),
  receiptLineId: z.uuid().nullish(),
  shipmentLineId: z.uuid().nullish(),
  costChargeId: z.uuid().nullish(),
  /** PO unit price and received quantity, supplied by the caller for the 3-way match. */
  expectedUnitPrice: money.nullish(),
  receivedQty: money.nullish(),
});

export const SupplierInvoiceIn = z.object({
  legalEntityId: z.uuid(),
  supplierId: z.uuid(),
  supplierInvoiceNo: z.string().trim().min(1).max(50),
  invoiceType: z.enum(['fg', 'material', 'freight', 'customs_broker', 'carrier', 'other']),
  invoiceDate: date,
  dueDate: date.optional(),
  currency: currency.optional(),
  amountTax: money.default('0'),
  notes: z.string().max(1000).optional(),
  lines: z.array(SupplierInvoiceLineIn).min(1).max(500),
});

export const HoldIn = z.object({ hold: z.boolean(), reason: z.string().max(200).optional() });

export const ApListQuery = z.object({
  legalEntityId: z.uuid().optional(),
  supplierId: z.uuid().optional(),
  status: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const DebitNoteIn = z.object({
  legalEntityId: z.uuid(),
  supplierId: z.uuid(),
  supplierInvoiceId: z.uuid().optional(),
  reason: z.enum(['penalty', 'shortage', 'return_to_supplier', 'price']),
  sourceType: z.string().max(60).optional(),
  sourceId: z.uuid().optional(),
  noteDate: date,
  currency: currency.optional(),
  amount: positiveMoney,
  notes: z.string().max(1000).optional(),
});

export const PaymentRunIn = z.object({
  legalEntityId: z.uuid(),
  bankAccountId: z.uuid(),
  runDate: date,
  dueBy: date,
  supplierInvoiceIds: z.array(z.uuid()).optional(),
});

export const DecisionIn = z.object({ comment: z.string().max(500).optional() });

export const ConfirmRunIn = z.object({
  paidOn: date,
  bankReference: z.string().trim().min(1).max(60),
  /** Optional per-currency override of the payment-date rate; otherwise OrgService.fxRate is used. */
  fxRates: z.record(currency, rate).optional(),
  /** Lines the bank rejected; they return to due (§6.5 failure path). */
  rejectedLineIds: z.array(z.uuid()).default([]),
  lineReferences: z.record(z.uuid(), z.string().min(1).max(60)).optional(),
});

// ---------- intercompany, landed cost ----------
export const IcInvoiceIn = z.object({
  sellerEntityId: z.uuid(),
  buyerEntityId: z.uuid(),
  shipmentId: z.uuid(),
  invoiceDate: date,
  currency: currency.optional(),
  markupPct: z
    .union([z.string(), z.number()])
    .transform(String)
    .refine((v) => /^\d+(\.\d{1,4})?$/.test(v), 'percent')
    .optional(),
  lines: z
    .array(z.object({ skuId: z.uuid(), qty, unitCost: money }))
    .min(1)
    .max(5000),
});

export const LandedCostIn = z.object({
  legalEntityId: z.uuid(),
  shipmentId: z.uuid(),
  kind: z.enum(['accrual', 'final', 'adjustment']),
  postingDate: date,
  currency: currency.optional(),
  freightAmount: money.default('0'),
  dutyAmount: money.default('0'),
  otherAmount: money.default('0'),
  locationId: z.uuid().optional(),
  /** `adjustment`: the LGX posting id of the late charge (one adjustment per LGX posting). */
  sourcePostingId: z.uuid().optional(),
  /**
   * `adjustment`: the part of the late charge that INV could not put on stock still held (goods already sold),
   * charged to COGS instead of inventory.
   */
  cogsAmount: money.optional(),
});

// ---------- close, FX, write-offs ----------
export const RevalueIn = z.object({ legalEntityId: z.uuid(), periodEnd: date });

export const PeriodActionIn = z.object({ legalEntityId: z.uuid() });

export const WriteOffIn = z.object({
  subjectType: z.enum(['supplier_invoice', 'debit_note']),
  subjectId: z.uuid(),
  writeOffDate: date,
  amount: positiveMoney,
  reason: z.string().trim().min(3).max(300),
});

export const RetryIn = z.object({ postingDate: date.optional() });

// ---------- reports ----------
export const TrialBalanceQuery = z.object({ legalEntityId: z.uuid(), from: date.optional(), asOf: date });
export const GlDetailQuery = z.object({ legalEntityId: z.uuid(), accountId: z.uuid(), from: date, to: date });
export const AgeingQuery = z.object({ legalEntityId: z.uuid(), asOf: date });

// ---------- tax documents, GST provider records (M4) ----------
export const TaxDocumentListQuery = z.object({
  legalEntityId: z.uuid().optional(),
  docKind: z.enum(['tax_invoice', 'credit_note', 'delivery_challan', 'bill_of_supply']).optional(),
  sourceType: z.string().max(60).optional(),
  sourceId: z.uuid().optional(),
  from: date.optional(),
  to: date.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/** §8.2 FIN `tax/gstr1-export?period=`: one GSTIN, one calendar month (YYYY-MM). */
export const Gstr1ExportIn = z.object({
  taxRegistrationId: z.uuid(),
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Period must be YYYY-MM'),
});

export const GstRecordQuery = z.object({
  legalEntityId: z.uuid().optional(),
  status: z.enum(['pending', 'generated', 'cancelled', 'failed']).optional(),
  sourceId: z.uuid().optional(),
});

export const EwayBillIn = z.object({
  transferId: z.uuid(),
  consignmentValue: positiveMoney,
  transportMode: z.enum(['road', 'rail', 'air', 'ship']).default('road'),
  vehicleNo: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{6,15}$/)
    .optional(),
  distanceKm: z.number().int().positive().max(4000).optional(),
});

// ---------- settlements ----------
export const SettlementImportIn = z
  .object({
    legalEntityId: z.uuid(),
    provider: z.string().trim().min(2).max(40),
    providerKind: z.enum(['gateway', 'card', 'upi']),
    batchRef: z.string().trim().min(1).max(60),
    settlementDate: date,
    currency: currency.default('INR'),
    bankAccountId: z.uuid().optional(),
    csv: z.string().min(1).max(5_000_000).optional(),
    fileId: z.uuid().optional(),
  })
  .refine((v) => !!v.csv !== !!v.fileId, 'Give either csv or fileId');

export const SettlementListQuery = z.object({
  legalEntityId: z.uuid(),
  status: z.enum(['imported', 'matched', 'posted']).optional(),
});

// ---------- accounting export (I11) ----------
export const AccountingExportIn = z.object({
  legalEntityId: z.uuid(),
  fiscalYear: z.string().max(9).optional(),
  periodNo: z.number().int().min(1).max(13).optional(),
  from: date.optional(),
  to: date.optional(),
  target: z
    .string()
    .regex(/^[a-z0-9_]{2,30}$/)
    .default('generic_csv'),
  onlyNew: z.boolean().default(false),
});
