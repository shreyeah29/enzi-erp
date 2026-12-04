import { z } from 'zod';

const cm = z.union([z.string().regex(/^\d+(\.\d{1,2})?$/), z.number().nonnegative()]).transform(String);
const positiveCm = z
  .union([z.string().regex(/^\d+(\.\d{1,2})?$/), z.number().positive()])
  .transform(String)
  .refine((v) => Number(v) > 0, 'Must be positive');
const signedCm = z.union([z.string().regex(/^-?\d+(\.\d{1,2})?$/), z.number()]).transform(String);
const qty = z.union([z.string().regex(/^\d+(\.\d{1,4})?$/), z.number().positive()]).transform(String);

// ---------- tech packs ----------
export const TechPackIn = z.object({
  styleId: z.uuid(),
  notes: z.string().max(4000).optional(),
  /** Copy POMs, values and BOM from this version; defaults to the latest version of the style. */
  copyFromId: z.uuid().optional(),
  copy: z.boolean().default(true),
});
export const TechPackPatch = z.object({ notes: z.string().max(4000).nullable() });
export const TechPackListQuery = z.object({
  styleId: z.uuid().optional(),
  status: z.enum(['draft', 'released', 'superseded']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

const PointIn = z
  .object({
    pomCode: z
      .string()
      .trim()
      .toUpperCase()
      .min(1)
      .max(20)
      .regex(/^[A-Z0-9][A-Z0-9_]*$/),
    description: z.string().min(1).max(200),
    toleranceMinusCm: cm,
    tolerancePlusCm: cm,
    /** Value per size code. */
    values: z.record(z.string(), positiveCm).optional(),
    /** Linear grading from a base size; values given explicitly override graded ones. */
    grading: z
      .object({ baseSize: z.string().min(1).max(10), baseValueCm: positiveCm, incrementCm: signedCm })
      .optional(),
  })
  .refine((p) => p.values || p.grading, 'values or grading is required');
export const MeasurementsIn = z
  .object({ points: z.array(PointIn).max(200) })
  .refine(
    (v) => new Set(v.points.map((p) => p.pomCode)).size === v.points.length,
    'POM codes must be unique within a tech pack',
  );
export type MeasurementsIn = z.infer<typeof MeasurementsIn>;

export const BomLineIn = z.object({
  materialId: z.uuid(),
  styleColourId: z.uuid().nullish(),
  placement: z.string().max(80).optional(),
  consumptionPerUnit: qty.optional(), // [ASM OD-33] optional until consumption norms are decided
  uom: z.string().min(1).max(10).optional(),
  wastagePct: z
    .union([z.string().regex(/^\d+(\.\d{1,4})?$/), z.number().nonnegative()])
    .transform(String)
    .refine((v) => Number(v) < 100, 'Must be below 100')
    .optional(),
  suppliedBy: z.enum(['enzi', 'factory']).optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
  notes: z.string().max(300).optional(),
});
export const BomLinePatch = BomLineIn.partial().extend({
  consumptionPerUnit: qty.nullish(),
  wastagePct: z
    .union([z.string().regex(/^\d+(\.\d{1,4})?$/), z.number().nonnegative()])
    .transform(String)
    .refine((v) => Number(v) < 100, 'Must be below 100')
    .nullish(),
  suppliedBy: z.enum(['enzi', 'factory']).nullish(),
});

export const AttachFileIn = z.object({
  fileId: z.uuid(),
  caption: z.string().max(300).optional(),
  capturedAt: z.iso.datetime().optional(),
});

// ---------- samples ----------
export const SampleType = z.enum(['proto', 'fit', 'pre_production']);
export const SampleIn = z.object({
  styleColourId: z.uuid(),
  supplierId: z.uuid(),
  sampleType: SampleType,
  quantity: z.number().int().min(1).max(999).default(1),
  requestedOn: z.iso.date().optional(),
  dueOn: z.iso.date().optional(),
  instructions: z.string().max(4000).optional(),
  revisionOfSampleId: z.uuid().optional(),
});
export const SamplePatch = z.object({
  supplierId: z.uuid().optional(),
  dueOn: z.iso.date().nullable().optional(),
  quantity: z.number().int().min(1).max(999).optional(),
  instructions: z.string().max(4000).nullable().optional(),
});
export const ReceiveIn = z.object({ receivedOn: z.iso.date().optional() });
export const ReviewIn = z.object({
  role: z.enum(['designer', 'founder']),
  decision: z.enum(['approved', 'changes_required', 'rejected']),
  comments: z.string().max(4000).optional(),
});
export type ReviewIn = z.infer<typeof ReviewIn>;
export const CommentIn = z.object({ body: z.string().trim().min(1).max(4000) });
export const RevokeIn = z.object({ note: z.string().trim().min(1).max(2000) });
export const SampleListQuery = z.object({
  status: z
    .enum(['requested', 'received', 'under_review', 'approved', 'changes_required', 'rejected', 'open'])
    .optional(),
  sampleType: SampleType.optional(),
  styleColourId: z.uuid().optional(),
  styleId: z.uuid().optional(),
  supplierId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export const EvaluateIn = z.object({
  styleId: z.uuid(),
  sizeId: z.uuid(),
  measurements: z
    .array(z.object({ pomCode: z.string().min(1).max(20), measuredCm: signedCm }))
    .min(1)
    .max(2000),
});
