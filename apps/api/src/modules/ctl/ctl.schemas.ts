import { z } from 'zod';

export const Severity = z.enum(['low', 'medium', 'high', 'critical']);

export const RaiseIn = z.object({
  exceptionType: z.string().regex(/^[a-z_]+$/),
  sourceType: z.string().min(1).max(60),
  sourceId: z.uuid(),
  title: z.string().min(1).max(300),
  severity: Severity.optional(),
  legalEntityId: z.uuid().nullish(),
  locationId: z.uuid().nullish(),
  ownerUserId: z.uuid().nullish(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type RaiseIn = z.infer<typeof RaiseIn>;

export const ListQuery = z.object({
  status: z.enum(['open', 'acknowledged', 'resolved', 'closed', 'active']).optional(),
  type: z.string().optional(),
  mine: z.coerce.boolean().optional(),
  overdue: z.coerce.boolean().optional(),
  locationId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const ReassignIn = z
  .object({
    ownerUserId: z.uuid().optional(),
    deadlineAt: z.iso.datetime({ offset: true }).optional(),
    note: z.string().min(1).max(2000),
  })
  .refine((v) => v.ownerUserId || v.deadlineAt, 'ownerUserId or deadlineAt is required');

export const CommentIn = z.object({ note: z.string().min(1).max(4000) });
export const ResolveIn = z.object({
  reasonCode: z.string().min(1).max(20),
  note: z.string().min(1).max(4000),
});

export const RulePatch = z.object({
  defaultOwnerRoleCode: z.string().optional(),
  escalationRoleCode: z.string().nullish(),
  deadlineHours: z.number().int().positive().optional(),
  escalateAfterHours: z.number().int().positive().nullish(),
  defaultSeverity: Severity.optional(),
  active: z.boolean().optional(),
});
