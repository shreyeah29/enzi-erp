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

// ---------- M4: morning dashboard, KPI definitions, report packs ----------
const IsoDate = z.iso.date();

export const MorningQuery = z.object({
  date: IsoDate.optional(),
  legalEntityId: z.uuid().optional(),
  locationId: z.uuid().optional(),
  live: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .transform((v) => v === true || v === 'true' || v === '1')
    .optional(),
});
export type MorningQuery = z.infer<typeof MorningQuery>;

export const KPI_CODES = [
  'SALES_BY_CHANNEL',
  'STOCK_OUTS',
  'ORDERS_NOT_SHIPPED',
  'LATE_POS',
  'RETURNS_RATE',
] as const;
export const KpiCode = z.enum(KPI_CODES);
export type KpiCode = z.infer<typeof KpiCode>;

export const KpiProposeIn = z
  .object({
    name: z.string().min(1).max(120).optional(),
    definitionText: z.string().min(1).max(4000),
    params: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const REPORT_CODES = [
  'DAILY_SALES',
  'WEEKLY_STOCK_HEALTH',
  'WEEKLY_SUPPLIER_PERF',
  'MONTHLY_PNL_PACK',
] as const;
export const ReportCode = z.enum(REPORT_CODES);
export type ReportCode = z.infer<typeof ReportCode>;

const Formats = z.array(z.enum(['html', 'csv'])).min(1);
const RoleCodes = z.array(z.string().regex(/^[A-Z_]+$/)).max(20);

export const ScheduleIn = z
  .object({
    reportCode: ReportCode,
    name: z.string().min(1).max(120),
    trigger: z.enum(['cron', 'period_soft_close']).default('cron'),
    cron: z.string().max(60).nullish(),
    timezone: z.string().max(60).default('Asia/Kolkata'),
    legalEntityId: z.uuid().nullish(),
    recipients: z.array(z.uuid()).max(100).default([]),
    recipientRoleCodes: RoleCodes.default([]),
    formats: Formats.default(['html', 'csv']),
    active: z.boolean().default(true),
  })
  .strict();

export const SchedulePatch = z
  .object({
    name: z.string().min(1).max(120).optional(),
    trigger: z.enum(['cron', 'period_soft_close']).optional(),
    cron: z.string().max(60).nullish(),
    timezone: z.string().max(60).optional(),
    legalEntityId: z.uuid().nullish(),
    recipients: z.array(z.uuid()).max(100).optional(),
    recipientRoleCodes: RoleCodes.optional(),
    formats: Formats.optional(),
    active: z.boolean().optional(),
  })
  .strict();

export const RunParams = z
  .object({
    businessDate: IsoDate.optional(),
    from: IsoDate.optional(),
    to: IsoDate.optional(),
  })
  .strict();
export type RunParams = z.infer<typeof RunParams>;

export const RunNowIn = z
  .object({
    scheduleId: z.uuid().optional(),
    reportCode: ReportCode.optional(),
    legalEntityId: z.uuid().nullish(),
    parameters: RunParams.default({}),
    recipients: z.array(z.uuid()).max(100).optional(),
  })
  .strict()
  .refine((v) => v.scheduleId || v.reportCode, 'scheduleId or reportCode is required');

export const ResendIn = z.object({ userIds: z.array(z.uuid()).max(100).optional() }).strict();

export const RunListQuery = z.object({
  reportCode: ReportCode.optional(),
  scheduleId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const RulePatch = z.object({
  defaultOwnerRoleCode: z.string().optional(),
  escalationRoleCode: z.string().nullish(),
  deadlineHours: z.number().int().positive().optional(),
  escalateAfterHours: z.number().int().positive().nullish(),
  defaultSeverity: Severity.optional(),
  active: z.boolean().optional(),
});
