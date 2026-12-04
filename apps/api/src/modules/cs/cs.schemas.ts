import { z } from 'zod';

export const CaseType = z.enum([
  'delivery_complaint',
  'negative_review',
  'order_query',
  'return_query',
  'other',
]);
export type CaseType = z.infer<typeof CaseType>;
export const Priority = z.enum(['low', 'medium', 'high', 'urgent']);
export type Priority = z.infer<typeof Priority>;
/** Manual intake channels (§4.15 b: phone, email or WhatsApp inbound copied in). `system` is set by event handlers. */
export const ManualSource = z.enum(['phone', 'email', 'whatsapp']);
export const RelatedType = z.enum(['om.order', 'om.fulfilment', 'pos.sale', 'rtn.return']);
export type RelatedType = z.infer<typeof RelatedType>;

const related = {
  relatedType: RelatedType.optional(),
  relatedId: z.uuid().optional(),
};
const bothOrNeither = (v: { relatedType?: unknown; relatedId?: unknown }) =>
  (v.relatedType === undefined) === (v.relatedId === undefined);

export const CaseIn = z
  .object({
    customerId: z.uuid(),
    caseType: CaseType.exclude(['negative_review']),
    source: ManualSource,
    categoryCode: z.string().min(1).max(30).optional(),
    subject: z.string().min(1).max(200),
    description: z.string().max(8000).optional(),
    priority: Priority.optional(),
    locationId: z.uuid().optional(),
    assignedTo: z.uuid().optional(),
    ...related,
  })
  .refine(bothOrNeither, 'relatedType and relatedId go together');
export type CaseIn = z.infer<typeof CaseIn>;

/** POST /cases/reviews: a negative review entered manually with its source and rating [ASM OD-48]. */
export const ReviewIn = z
  .object({
    customerId: z.uuid().optional(),
    reviewSource: z.string().min(1).max(60),
    rating: z.number().int().min(1).max(5),
    reviewText: z.string().min(1).max(8000),
    reviewRef: z.string().max(500).optional(),
    reviewedAt: z.iso.datetime({ offset: true }).optional(),
    categoryCode: z.string().min(1).max(30).optional(),
    priority: Priority.optional(),
    locationId: z.uuid().optional(),
    assignedTo: z.uuid().optional(),
    ...related,
  })
  .refine(bothOrNeither, 'relatedType and relatedId go together');
export type ReviewIn = z.infer<typeof ReviewIn>;

export const CasePatch = z.object({
  categoryCode: z.string().min(1).max(30).nullish(),
  priority: Priority.optional(),
  subject: z.string().min(1).max(200).optional(),
  description: z.string().max(8000).nullish(),
});

export const ListQuery = z.object({
  status: z.enum(['open', 'in_progress', 'resolved', 'closed', 'active']).optional(),
  caseType: CaseType.optional(),
  assignedTo: z.uuid().optional(),
  mine: z.coerce.boolean().optional(),
  unassigned: z.coerce.boolean().optional(),
  breached: z.coerce.boolean().optional(),
  customerId: z.uuid().optional(),
  relatedId: z.uuid().optional(),
  locationId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const AssignIn = z.object({ userId: z.uuid(), note: z.string().max(2000).optional() });

export const NoteIn = z.object({
  /** `internal`: agent note. `inbound`: a customer message received by phone, email or WhatsApp and copied in. */
  kind: z.enum(['internal', 'inbound']).default('internal'),
  channel: z.enum(['phone', 'email', 'whatsapp', 'sms']).optional(),
  note: z.string().min(1).max(8000),
});

export const ReplyIn = z.object({
  message: z.string().min(1).max(4000),
  channel: z.enum(['whatsapp', 'email']).optional(),
});

export const AttachmentIn = z.object({
  fileId: z.uuid(),
  caption: z.string().max(300).optional(),
});

export const ResolveIn = z.object({ resolutionNote: z.string().trim().min(1).max(8000) });
export const CloseIn = z.object({ resolutionNote: z.string().trim().min(1).max(8000).optional() });
export const ReopenIn = z.object({ note: z.string().trim().min(1).max(4000) });

export const CategoryIn = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{1,29}$/),
  name: z.string().min(1).max(100),
  caseType: CaseType,
  defaultPriority: Priority.default('medium'),
});
export const CategoryPatch = z.object({
  name: z.string().min(1).max(100).optional(),
  defaultPriority: Priority.optional(),
  active: z.boolean().optional(),
});

export const SlaPatch = z.object({
  firstResponseHours: z
    .number()
    .int()
    .positive()
    .max(24 * 30)
    .optional(),
  resolutionHours: z
    .number()
    .int()
    .positive()
    .max(24 * 90)
    .optional(),
});

export const ReportQuery = z.object({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});
