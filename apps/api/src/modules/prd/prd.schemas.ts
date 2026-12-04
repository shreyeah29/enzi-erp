import { z } from 'zod';

const date = z.iso.date();
const qty = z
  .union([z.string().regex(/^\d+(\.\d{1,3})?$/), z.number().nonnegative()])
  .transform((v) => String(v));
const positiveQty = qty.refine((v) => Number(v) > 0, 'must be greater than zero');
const code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9_]{0,29}$/);
const uom = z.string().trim().toUpperCase().min(1).max(10);

export const PoType = z.enum(['finished_goods', 'material', 'service']);

export const TemplateIn = z.object({
  code,
  poType: PoType,
  name: z.string().trim().min(1).max(100),
  seq: z.number().int().min(1).max(100),
  offsetDaysBeforeExFactory: z.number().int().min(0).max(365).default(0),
  isExFactory: z.boolean().default(false),
});
export const TemplatePatch = z
  .object({
    name: z.string().trim().min(1).max(100),
    seq: z.number().int().min(1).max(100),
    offsetDaysBeforeExFactory: z.number().int().min(0).max(365),
    status: z.enum(['active', 'inactive']),
  })
  .partial();
export const TemplateQuery = z.object({ poType: PoType.optional() });

export const OrderListQuery = z.object({
  status: z.string().optional(),
  supplierId: z.uuid().optional(),
  late: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const ProgressIn = z
  .object({
    milestoneCode: code.optional(),
    milestoneTemplateId: z.uuid().optional(),
    reportDate: date,
    qtyCompleted: z.number().int().min(0).default(0),
    /** The milestone finished on `actualDate` (defaults to the report date). */
    milestoneDone: z.boolean().default(false),
    actualDate: date.optional(),
    forecastExFactoryDate: date.optional(),
    /** Forecast for this milestone when it is not done yet. */
    forecastDate: date.optional(),
    remarks: z.string().max(4000).optional(),
    reportFileIds: z.array(z.uuid()).max(10).default([]),
    photoFileIds: z.array(z.uuid()).max(20).default([]),
  })
  .refine(
    (v) => v.milestoneCode || v.milestoneTemplateId,
    'milestoneCode or milestoneTemplateId is required',
  );
export type ProgressIn = z.infer<typeof ProgressIn>;

export const ProgressQuery = z.object({ poId: z.uuid().optional() });

export const DelayListQuery = z.object({
  status: z.enum(['open', 'closed']).optional(),
  penaltyStatus: z.enum(['not_applicable', 'calculated', 'confirmed', 'waived', 'posted']).optional(),
  supplierId: z.uuid().optional(),
  poId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export const DelayReasonIn = z.object({
  reasonCode: z.string().trim().toUpperCase().min(1).max(20),
  note: z.string().max(2000).optional(),
});
export const PenaltyDecisionIn = z.object({ note: z.string().trim().min(1).max(2000) });
export const PenaltyConfirmIn = z.object({ note: z.string().trim().max(2000).optional() });

export const MaterialIssueIn = z.object({
  poId: z.uuid(),
  fromLocationId: z.uuid(),
  toLocationId: z.uuid(),
  issueDate: date.optional(),
  notes: z.string().max(2000).optional(),
  lines: z
    .array(z.object({ materialId: z.uuid(), qty: positiveQty, uom }))
    .min(1)
    .max(200),
});
export const MaterialIssueQuery = z.object({
  poId: z.uuid().optional(),
  status: z.enum(['draft', 'issued', 'cancelled']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const ConsumptionIn = z
  .object({
    poId: z.uuid(),
    materialId: z.uuid(),
    qtyConsumed: qty.default('0'),
    qtyWasted: qty.default('0'),
    uom,
    reportedOn: date,
    remarks: z.string().max(2000).optional(),
  })
  .refine((v) => Number(v.qtyConsumed) + Number(v.qtyWasted) > 0, 'qtyConsumed or qtyWasted is required');
export const ConsumptionQuery = z.object({ poId: z.uuid().optional() });

export const FieldUploadIn = z.object({
  originalName: z.string().min(1).max(255),
  mimeType: z.string().min(3).max(100),
  sizeBytes: z
    .number()
    .int()
    .nonnegative()
    .max(50 * 1024 * 1024),
});
