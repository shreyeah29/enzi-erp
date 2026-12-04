import { z } from 'zod';

/**
 * Response shapes of the endpoints ENZI Field uses. They mirror the API's camelCase output (database rows passed
 * through `toApi`): auth from apps/api/src/platform/iam, inspections from modules/qa, production from modules/prd,
 * self-service from modules/hr. Auth shapes are Zod schemas parsed at runtime, as in the Back Office.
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

// ---------- files (platform doc: intent -> PUT -> confirm) ----------
export interface FileObject {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number | string;
  status: string;
}
export interface UploadIntent {
  file: FileObject;
  uploadUrl: string;
}
export interface Attachment {
  id: string;
  fileId: string;
  purpose: string;
  caption: string | null;
  capturedAt: string | null;
  originalName: string;
  mimeType: string;
}

// ---------- QA (modules/qa) ----------
export type DefectClass = 'minor' | 'major' | 'critical';
export const DEFECT_CLASSES: DefectClass[] = ['critical', 'major', 'minor'];

export interface DefectType {
  id: string;
  code: string;
  name: string;
  defaultClass: DefectClass;
  isMeasurement: boolean;
  status: string;
}

export type InspectionStatus = 'planned' | 'in_progress' | 'submitted' | 'closed' | 'cancelled';
export type InspectionResult = 'pending' | 'pass' | 'fail';

export interface InspectionSummary {
  id: string;
  inspectionNo: string;
  inspectionType: string;
  status: InspectionStatus;
  result: InspectionResult;
  poId: string;
  lotQty: number;
  codeLetter: string;
  sampleSize: number;
  scheduledOn: string | null;
  actualProductionSite: string | null;
  inspectorName?: string;
}

export interface InspectionLot {
  id: string;
  poLineId: string;
  skuId: string | null;
  styleId: string | null;
  sizeId: string | null;
  lotQty: number;
}

export interface DefectRecord {
  id: string;
  defectCode: string;
  defectName: string;
  defectClass: DefectClass;
  qty: number;
  poLineId: string | null;
  note: string | null;
}

export interface MeasurementResult {
  id: string;
  poLineId: string;
  pieceNo: number;
  pomCode: string;
  specCm: string;
  toleranceMinusCm: string;
  tolerancePlusCm: string;
  measuredCm: string;
  deviationCm: string;
  withinTolerance: boolean;
}

export interface InspectionDetail extends InspectionSummary {
  sampleInspected: number | null;
  acceptCritical: number;
  acceptMajor: number;
  rejectMajor: number;
  acceptMinor: number;
  rejectMinor: number;
  criticalCount: number;
  majorCount: number;
  minorCount: number;
  measurementDefects: number;
  computedResult: InspectionResult;
  notes: string | null;
  allowedActions: string[];
  failedClasses: DefectClass[];
  lots: InspectionLot[];
  defects: DefectRecord[];
  measurements: MeasurementResult[];
  photos: Attachment[];
}

export interface DefectIn {
  defectCode: string;
  defectClass: DefectClass;
  qty: number;
}
export interface PieceIn {
  poLineId: string;
  pieceNo: number;
  values: { pomCode: string; measuredCm: string }[];
}
export interface SubmitIn {
  sampleInspected?: number;
  defects?: DefectIn[];
  pieces?: PieceIn[];
  notes?: string;
}

// ---------- PRD (modules/prd) ----------
export interface OrderMilestone {
  code: string;
  name: string;
  seq: number;
  status: 'pending' | 'in_progress' | 'done' | 'late';
  plannedDate: string | null;
  forecastDate: string | null;
  actualDate: string | null;
  qtyCompleted: number;
}

export interface ProductionOrder {
  id: string;
  poId: string;
  poNo: string;
  supplierCode: string;
  supplierName: string;
  exFactoryDate: string | null;
  forecastExFactoryDate: string | null;
  actualExFactoryDate: string | null;
  lateAfter: string | null;
  lastUpdateOn: string | null;
  daysLate?: number | null;
  status: 'planned' | 'in_production' | 'ex_factory' | 'cancelled';
  milestones: OrderMilestone[] | null;
}

export interface ProgressUpdate {
  id: string;
  milestoneCode: string;
  milestoneName: string;
  reportDate: string;
  qtyCompleted: number;
  remarks: string | null;
  enteredByName: string | null;
  attachments: Attachment[];
}

export interface ProductionOrderDetail extends Omit<ProductionOrder, 'milestones'> {
  milestones: OrderMilestone[];
  progressUpdates: ProgressUpdate[];
  openDelay: { daysLate: number; status: string } | null;
}

export interface ProgressIn {
  milestoneCode: string;
  reportDate: string;
  qtyCompleted: number;
  milestoneDone: boolean;
  forecastDate?: string;
  forecastExFactoryDate?: string;
  remarks?: string;
  photoFileIds: string[];
}

// ---------- HR self-service (modules/hr) ----------
export type TripStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'cancelled' | 'closed';
export interface Trip {
  id: string;
  tripNo: string;
  purpose: string;
  destinationCountry: string;
  destinationCity: string;
  startDate: string;
  endDate: string;
  allowanceAmount: string;
  currency: string;
  status: TripStatus;
}
export interface Topup {
  id: string;
  amount: string;
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  createdAt: string;
}
export interface TripDetail extends Trip {
  approvedTopups: string;
  cap: string;
  topups: Topup[];
  claimed: { currency: string; total: string; claims: number }[];
  allowedActions: string[];
}
export interface TripIn {
  purpose: string;
  destinationCountry: string;
  destinationCity: string;
  startDate: string;
  endDate: string;
  allowanceAmount: string;
  currency?: string;
}

export type ClaimStatus =
  'draft' | 'submitted' | 'manager_approved' | 'rejected' | 'included_in_payroll' | 'paid';
export interface Claim {
  id: string;
  claimNo: string;
  tripId: string | null;
  claimDate: string;
  baseCurrency: string;
  totalBase: string;
  overAllowanceBase: string;
  description: string | null;
  status: ClaimStatus;
}
export type ExpenseCategory = 'travel' | 'hotel' | 'meals' | 'local_conveyance';
export interface ExpenseLine {
  id: string;
  category: ExpenseCategory;
  spendDate: string;
  description: string | null;
  amount: string;
  currency: string;
  fxRateClaimDate: string;
  amountBase: string;
  receiptFileId: string | null;
}
export interface ClaimDetail extends Claim {
  lines: ExpenseLine[];
  receipts: Attachment[];
  allowedActions: string[];
}
export interface LineIn {
  category: ExpenseCategory;
  spendDate: string;
  description?: string;
  amount: string;
  currency: string;
  receiptFileId?: string;
}

export interface Punch {
  id: string;
  punchedAt: string;
  direction: 'in' | 'out';
  method: string;
  source: string;
}
export interface AttendanceDay {
  id: string;
  workDate: string;
  firstIn: string | null;
  lastOut: string | null;
  workedMinutes: number;
  status: string;
}
export interface MyAttendance {
  days: AttendanceDay[];
  punches: Punch[];
}
export interface PunchIn {
  direction: 'in' | 'out';
  geoLat?: number;
  geoLng?: number;
  deviceRef?: string;
}
