import { z } from 'zod';

/**
 * Response shapes of the platform endpoints the Back Office uses (apps/api/src/platform/**). They mirror the API's
 * camelCase output. Auth shapes are Zod schemas and are parsed at runtime; when these move into `@enzi/contracts`
 * the API and this app will share one definition (spec §7.2).
 */

export const TokenPairSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresIn: z.number(),
  mfaEnrolmentRequired: z.boolean().optional().default(false),
});
export type TokenPairResponse = z.infer<typeof TokenPairSchema>;

export const MeSchema = z.object({
  id: z.string(),
  email: z.string(),
  displayName: z.string(),
  userType: z.string(),
  mfaRequired: z.boolean(),
  mfaEnrolled: z.boolean(),
  roles: z.array(
    z.object({
      role: z.string(),
      scopeType: z.string(),
      scopeId: z.string().nullable(),
      scopeCode: z.string().nullable().optional(),
    }),
  ),
  permissions: z.array(z.string()),
});
export type Me = z.infer<typeof MeSchema>;

export const MfaEnrolSchema = z.object({ secret: z.string(), otpauthUri: z.string() });
export type MfaEnrol = z.infer<typeof MfaEnrolSchema>;

interface Std {
  id: string;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired';
export interface ApprovalRequest extends Std {
  policyId: string;
  policyCode: string;
  subjectType: string;
  subjectId: string;
  subjectSnapshot: Record<string, unknown>;
  legalEntityId: string | null;
  locationId: string | null;
  requestedBy: string;
  status: ApprovalStatus;
  currentStep: number;
  stepDueAt: string | null;
  decidedAt: string | null;
  roleCode?: string | null;
}
export interface ApprovalDecision {
  id: string;
  requestId: string;
  stepNo: number;
  decidedBy: string;
  decision: 'approve' | 'reject';
  comment: string | null;
  channel: string;
  decidedAt: string;
}
export interface ApprovalDetail extends ApprovalRequest {
  decisions: ApprovalDecision[];
}

export interface LegalEntity extends Std {
  code: string;
  name: string;
  countryCode: string;
  functionalCurrency: string;
  timezone: string;
  registrationNo: string | null;
  holdsStock: boolean;
  status: 'active' | 'inactive';
}

export interface TaxRegistration extends Std {
  legalEntityId: string;
  taxType: 'IN_GST' | 'SG_GST' | 'OTHER';
  registrationNo: string;
  stateCode: string | null;
  effectiveFrom: string | null;
  effectiveTo: string | null;
}

export const LOCATION_TYPES = [
  'warehouse',
  'store',
  'office',
  'supplier_site',
  'in_transit',
  'customs',
] as const;
export type LocationType = (typeof LOCATION_TYPES)[number];
export interface Location extends Std {
  code: string;
  name: string;
  type: LocationType;
  legalEntityId: string;
  taxRegistrationId: string | null;
  supplierId: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  addressLine3: string | null;
  city: string | null;
  stateCode: string | null;
  postalCode: string | null;
  countryCode: string | null;
  isOnlineFulfilment: boolean;
  isSellable: boolean;
  openedOn: string | null;
  closedOn: string | null;
  status: 'planned' | 'active' | 'closed';
}

export interface Currency {
  code: string;
  name: string;
  minorUnits: number;
}

export interface FxRate extends Std {
  fromCurrency: string;
  toCurrency: string;
  rateDate: string;
  rate: string;
  rateType: 'reference' | 'bank_actual' | 'customs';
  source: string;
}

export interface Uom {
  code: string;
  name: string;
  dimension: 'count' | 'length' | 'mass' | 'package';
}
export interface UomConversion extends Std {
  materialId: string | null;
  fromUom: string;
  toUom: string;
  factor: string;
}

export const REASON_DOMAINS = [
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
] as const;
export interface ReasonCode extends Std {
  domain: (typeof REASON_DOMAINS)[number];
  code: string;
  description: string;
  requiresNote: boolean;
  status: 'active' | 'inactive';
}

export interface NumberSeries extends Std {
  docType: string;
  legalEntityId: string;
  taxRegistrationId: string | null;
  locationId: string | null;
  fiscalYear: string;
  prefix: string;
  padWidth: number;
  nextValue: string | number;
  gapFree: boolean;
}

export type PeriodStatus = 'open' | 'soft_closed' | 'closed';
export interface FiscalPeriod extends Std {
  legalEntityId: string;
  fiscalYear: string;
  periodNo: number;
  startDate: string;
  endDate: string;
  status: PeriodStatus;
}

export type UserStatus = 'active' | 'locked' | 'deactivated';
export interface RoleAssignment {
  assignmentId: string;
  role: string;
  scopeType: 'global' | 'legal_entity' | 'location';
  scopeId: string | null;
}
export interface User {
  id: string;
  email: string;
  displayName: string;
  userType: string;
  status: UserStatus;
  mfaRequired: boolean;
  mfaEnrolled: boolean;
  lastLoginAt: string | null;
  rowVersion: number;
  roles: RoleAssignment[];
}

export interface Role extends Std {
  code: string;
  name: string;
  isSystem: boolean;
  defaultScope: string;
  permissions: string[];
}
export interface Permission {
  id: string;
  code: string;
  description: string;
  isSensitive: boolean;
}
export type AddPermissionResult =
  { status: 'granted' } | { status: 'pending_approval'; approvalRequestId: string };

export interface Device {
  id: string;
  locationId: string;
  deviceType: 'till_pc' | 'tablet' | 'handheld' | 'field_phone';
  label: string | null;
  status: 'pending' | 'active' | 'revoked';
  createdAt: string;
}
export interface EnrolledDevice extends Omit<Device, 'createdAt'> {
  deviceToken: string;
}

export const AUDIT_ACTIONS = [
  'create',
  'update',
  'state_change',
  'approve',
  'reject',
  'export',
  'login',
  'login_failed',
  'view_sensitive',
  'denied',
  'delete',
] as const;
export interface AuditEntry {
  id: string;
  occurredAt: string;
  actorType: string;
  actorId: string | null;
  action: (typeof AUDIT_ACTIONS)[number];
  subjectType: string;
  subjectId: string | null;
  before: unknown;
  after: unknown;
  ip: string | null;
  deviceId: string | null;
  requestId: string | null;
}

export interface DeadLetter {
  id: string;
  subscriber: string;
  attempts: number;
  lastError: string | null;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  occurredAt: string;
}

/** `lastRun` is returned as a raw database row (snake_case). */
export interface Job {
  code: string;
  lastRun: {
    job_code: string;
    started_at: string;
    finished_at: string | null;
    status: string;
    detail: unknown;
  } | null;
}
