import { z } from 'zod';

const code = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[A-Z0-9][A-Z0-9_-]*$/, 'use upper-case letters, digits, - and _');
const date = z.iso.date();

export const LegalEntityIn = z.object({
  code: code(10),
  name: z.string().trim().min(1).max(200),
  countryCode: z.string().length(2).toUpperCase(),
  functionalCurrency: z.string().length(3).toUpperCase(),
  timezone: z.string().min(3).max(40),
  registrationNo: z.string().max(50).optional(),
  holdsStock: z.boolean(),
});
export const LegalEntityPatch = LegalEntityIn.omit({ code: true })
  .partial()
  .extend({ status: z.enum(['active', 'inactive']).optional() });

export const TaxRegistrationIn = z.object({
  legalEntityId: z.uuid(),
  taxType: z.enum(['IN_GST', 'SG_GST', 'OTHER']),
  registrationNo: z.string().trim().toUpperCase().min(3).max(20),
  stateCode: z.string().length(2).optional(),
  effectiveFrom: date.optional(),
  effectiveTo: date.optional(),
});

export const LocationIn = z.object({
  code: code(20),
  name: z.string().trim().min(1).max(200),
  type: z.enum(['warehouse', 'store', 'office', 'supplier_site', 'in_transit', 'customs']),
  legalEntityId: z.uuid(),
  taxRegistrationId: z.uuid().optional(),
  supplierId: z.uuid().optional(),
  addressLine1: z.string().max(200).optional(),
  addressLine2: z.string().max(200).optional(),
  addressLine3: z.string().max(200).optional(),
  city: z.string().max(100).optional(),
  stateCode: z.string().length(2).optional(),
  postalCode: z.string().max(12).optional(),
  countryCode: z.string().length(2).toUpperCase().optional(),
  isOnlineFulfilment: z.boolean().default(false),
  isSellable: z.boolean().optional(),
  openedOn: date.optional(),
  status: z.enum(['planned', 'active', 'closed']).default('active'),
});
export const LocationPatch = LocationIn.omit({ code: true, legalEntityId: true, type: true })
  .partial()
  .extend({ closedOn: date.optional() });

export const FxRateIn = z.object({
  fromCurrency: z.string().length(3).toUpperCase(),
  toCurrency: z.string().length(3).toUpperCase(),
  rateDate: date,
  rate: z.union([z.string().regex(/^\d+(\.\d{1,8})?$/), z.number().positive()]),
  rateType: z.enum(['reference', 'bank_actual', 'customs']).default('reference'),
  source: z.string().max(50).default('manual'),
});

export const UomConversionIn = z.object({
  materialId: z.uuid().optional(),
  fromUom: z.string().max(10),
  toUom: z.string().max(10),
  factor: z.union([z.string().regex(/^\d+(\.\d{1,8})?$/), z.number().positive()]),
});

export const NumberSeriesIn = z.object({
  docType: z
    .string()
    .trim()
    .min(2)
    .max(40)
    .regex(/^[A-Z][A-Z0-9_]*$/),
  legalEntityId: z.uuid(),
  taxRegistrationId: z.uuid().optional(),
  locationId: z.uuid().optional(),
  fiscalYear: z.string().regex(/^\d{4}(-\d{2})?$/),
  prefix: z
    .string()
    .min(1)
    .max(16)
    .regex(/^[A-Z0-9/-]+$/),
  padWidth: z.number().int().min(1).max(12).default(5),
  nextValue: z.number().int().positive().default(1),
  gapFree: z.boolean().default(false),
});

export const FiscalYearIn = z.object({
  legalEntityId: z.uuid(),
  fiscalYear: z.string().regex(/^\d{4}(-\d{2})?$/),
  startDate: date,
  months: z.number().int().min(1).max(18).default(12),
});

export const ReasonCodeIn = z.object({
  domain: z.enum([
    'adjustment',
    'count_variance',
    'delay',
    'return',
    'cancellation',
    'cash_difference',
    'exception_resolution',
    'po_change',
    'discrepancy',
    'defect',
  ]),
  code: code(20),
  description: z.string().min(1).max(200),
  requiresNote: z.boolean().default(false),
});
