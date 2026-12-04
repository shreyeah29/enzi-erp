import { z } from 'zod';

const code = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Z0-9][A-Z0-9_-]*$/, 'Use upper-case letters, digits, - and _');

export const InspectionLevel = z.enum(['S-1', 'S-2', 'S-3', 'S-4', 'I', 'II', 'III']);
export const DefectClass = z.enum(['minor', 'major', 'critical']);
export const InspectionType = z.enum(['material', 'inline', 'final', 'receipt']);
export const InspectorKind = z.enum(['enzi_staff', 'per_visit', 'agency']);
const dateOnly = z.iso.date();
const cm = z.union([z.string().regex(/^\d{1,4}(\.\d{1,2})?$/), z.number().nonnegative()]);

// ---------- set-up ----------
export const SamplingPlanIn = z.object({
  code: code(30),
  name: z.string().min(1).max(200),
  aql: z.coerce.number().positive(),
  aqlMinor: z.coerce.number().positive().optional(),
  inspectionLevel: InspectionLevel.default('II'),
  acceptCritical: z.number().int().min(0).default(0),
  isDefault: z.boolean().default(false),
});
export const SamplingPlanPatch = z.object({
  name: z.string().min(1).max(200).optional(),
  status: z.enum(['active', 'inactive']).optional(),
  isDefault: z.literal(true).optional(),
});
export const LookupQuery = z.object({ lotQty: z.coerce.number().int().positive() });

export const DefectTypeIn = z.object({
  code: code(20),
  name: z.string().min(1).max(200),
  defaultClass: DefectClass,
});
export const DefectTypePatch = z.object({
  name: z.string().min(1).max(200).optional(),
  defaultClass: DefectClass.optional(),
  status: z.enum(['active', 'inactive']).optional(),
});

// ---------- inspections ----------
export const InspectionIn = z.object({
  inspectionType: InspectionType,
  lines: z
    .array(z.object({ poLineId: z.uuid(), lotQty: z.number().int().positive() }))
    .min(1)
    .max(200),
  inspectorUserId: z.uuid().optional(),
  inspectorKind: InspectorKind.default('enzi_staff'),
  samplingPlanId: z.uuid().optional(),
  locationId: z.uuid().optional(),
  actualProductionSite: z.string().max(200).optional(),
  scheduledOn: dateOnly.optional(),
  notes: z.string().max(4000).optional(),
});
export type InspectionIn = z.infer<typeof InspectionIn>;

export const DefectIn = z.object({
  defectCode: z.string().min(1).max(20),
  defectClass: DefectClass.optional(),
  qty: z.number().int().positive().default(1),
  poLineId: z.uuid().optional(),
  note: z.string().max(2000).optional(),
});
export const DefectsIn = z.object({ defects: z.array(DefectIn).max(500) });

export const PieceIn = z.object({
  poLineId: z.uuid(),
  pieceNo: z.number().int().positive().max(2000),
  values: z
    .array(z.object({ pomCode: z.string().min(1).max(30), measuredCm: cm }))
    .min(1)
    .max(100),
});
export const MeasurementsIn = z.object({ pieces: z.array(PieceIn).max(2000) });

export const PhotoIn = z.object({
  fileId: z.uuid(),
  caption: z.string().max(300).optional(),
  capturedAt: z.iso.datetime().optional(),
  geoLat: z.number().min(-90).max(90).optional(),
  geoLng: z.number().min(-180).max(180).optional(),
});

/** Field submit carries the offline draft in one call; every part is optional. */
export const SubmitIn = z.object({
  sampleInspected: z.number().int().positive().optional(),
  defects: z.array(DefectIn).max(500).optional(),
  pieces: z.array(PieceIn).max(2000).optional(),
  notes: z.string().max(4000).optional(),
});

export const OverrideIn = z.object({
  result: z.enum(['pass', 'fail']),
  reason: z.string().min(3).max(2000),
});

export const ReleaseIn = z.object({
  lines: z
    .array(z.object({ poLineId: z.uuid(), qty: z.number().int().positive() }))
    .min(1)
    .optional(),
});

export const DisposeIn = z.object({
  outcome: z.enum(['send_back_to_supplier', 'rework', 'special_use']),
  note: z.string().max(2000).optional(),
});

export const ReInspectIn = z.object({
  inspectorUserId: z.uuid().optional(),
  scheduledOn: dateOnly.optional(),
  notes: z.string().max(4000).optional(),
});

export const CancelIn = z.object({ reason: z.string().min(3).max(2000) });

export const ListQuery = z.object({
  status: z.string().optional(),
  result: z.enum(['pending', 'pass', 'fail']).optional(),
  type: z.enum(['material', 'inline', 'final', 'receipt', 're_inspection']).optional(),
  poId: z.uuid().optional(),
  supplierId: z.uuid().optional(),
  mine: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const ReportQuery = z.object({
  from: dateOnly.optional(),
  to: dateOnly.optional(),
});
