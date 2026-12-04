import { z } from 'zod';

/**
 * Response shapes of the endpoints ENZI Store uses. They mirror the API's camelCase output (database rows passed
 * through `toApi`): auth from apps/api/src/platform/iam, POS from modules/pos (`/store/pos`), CRM membership from
 * modules/crm (`/store/members`), WMS handheld from modules/wms (`/store/wms`), punch from modules/hr (`/store/hr`).
 * Auth shapes are Zod schemas parsed at runtime, as in the Back Office and Field.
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
  /** A staff PIN is set (spec §7.7); PIN sign-in on the till needs one. */
  pinSet: z.boolean().optional(),
  pinLocked: z.boolean().optional(),
  /** Set when this is a PIN session bound to a registered device. */
  deviceId: z.string().nullable().optional(),
});
export type Me = z.infer<typeof MeSchema>;

export const MfaEnrolSchema = z.object({ secret: z.string(), otpauthUri: z.string() });
export type MfaEnrol = z.infer<typeof MfaEnrolSchema>;

/** Money as the API sends it: a decimal string. */
export type Money = string;

// ---------- registers and sessions (modules/pos) ----------
export interface Register {
  id: string;
  locationId: string;
  code: string;
  name: string | null;
  deviceId: string;
  cardTerminalRef: string | null;
  status: 'active' | 'inactive';
  currentSessionId: string | null;
}

export type CountedTender = 'cash' | 'card' | 'upi';
export const COUNTED_TENDERS: CountedTender[] = ['cash', 'card', 'upi'];

export interface TenderCount {
  tenderType: string;
  expectedAmount: Money;
  countedAmount: Money;
  difference: Money;
  denominations: Record<string, number> | null;
  reasonCode: string | null;
  note: string | null;
}

export interface Session {
  id: string;
  sessionNo: string;
  registerId: string;
  locationId: string;
  businessDate: string;
  openingFloat: Money;
  status: 'open' | 'closing' | 'closed' | 'reconciled';
  countsSubmittedAt: string | null;
  totalDifference?: Money | null;
  completedSales?: number;
  openCarts?: number;
  /** Present only once the blind count is in (§5.14.2). */
  counts?: TenderCount[];
}

export interface CountIn {
  tenderType: CountedTender;
  countedAmount: string;
  denominations?: Record<string, number>;
}
export interface CloseReason {
  tenderType: CountedTender;
  reasonCode: string;
  note?: string;
}

// ---------- sales ----------
export type TenderType = 'cash' | 'card' | 'upi' | 'store_credit' | 'points';

export interface SaleLine {
  id: string;
  lineNo: number;
  skuId: string;
  qty: number;
  unitPrice: Money;
  mrp: Money | null;
  taxRatePct: string;
  taxAmount: Money;
  lineNet: Money;
  returnOfSaleLineId: string | null;
  inspectionOutcome: InspectionOutcome | null;
  skuCode?: string;
  styleName?: string;
  colourName?: string;
  sizeCode?: string;
  barcode?: string;
  /** Lookup results only: quantity still returnable. */
  returnableQty?: number;
}

export interface Payment {
  id: string;
  tenderType: TenderType;
  amount: Money;
  tenderedAmount: Money | null;
  changeAmount: Money;
  terminalTxnRef: string | null;
  cardLast4: string | null;
  points: number | null;
  status: 'pending' | 'approved' | 'declined' | 'voided';
}

export interface Sale {
  id: string;
  saleNo: string;
  sessionId: string;
  registerId: string;
  locationId: string;
  saleType: 'sale' | 'return' | 'exchange';
  originalSaleId: string | null;
  customerId: string | null;
  isMemberPriced: boolean;
  grossAmount: Money;
  taxAmount: Money;
  roundingAmount: Money;
  netAmount: Money;
  returnCreditAmount: Money;
  payableAmount: Money;
  refundAmount: Money;
  amountDue: Money;
  invoiceNo: string | null;
  creditNoteNo: string | null;
  status: 'cart' | 'completed' | 'voided' | 'abandoned';
  completedAt: string | null;
  /** Set while the cart is on hold (parked); recall it to continue. */
  heldAt?: string | null;
  holdNote?: string | null;
  /** The approval request of a void, once one was asked for. */
  voidApprovalId?: string | null;
  voidReason?: string | null;
  lines: SaleLine[];
  payments: Payment[];
  /** addLine only: the store does not have the quantity free (§10.7). */
  stockWarning?: { skuId: string; free: number; requested: number; hint: string };
}

export interface ReceiptLine {
  skuCode: string;
  description: string;
  hsnCode: string | null;
  qty: number;
  unitPrice: Money;
  taxRatePct: string;
  taxableAmount: Money;
  cgst: Money;
  sgst: Money;
  lineNet: Money;
  returned: boolean;
  inspectionOutcome: string | null;
}

export interface Receipt {
  title: string;
  duplicate: boolean;
  cancelled: boolean;
  seller: {
    legalName: string;
    gstin: string | null;
    stateCode: string | null;
    store: string;
    storeCode: string;
    city: string | null;
  };
  invoiceNo: string | null;
  creditNoteNo: string | null;
  originalInvoiceNo: string | null;
  saleNo: string;
  date: string | null;
  placeOfSupply: string | null;
  customer: { firstName?: string | null; lastName?: string | null; phone?: string | null } | null;
  lines: ReceiptLine[];
  totals: {
    gross: Money;
    taxable: Money;
    cgst: Money;
    sgst: Money;
    rounding: Money;
    net: Money;
    payable: Money;
    refundToStoreCredit: Money;
  };
  tenders: {
    tenderType: TenderType;
    amount: Money;
    tendered: Money | null;
    change: Money | null;
    reference: string | null;
    cardLast4: string | null;
    points: number | null;
  }[];
  member: { memberNo: string; tier: string; pointsEarnedPending: number; pointsBalance: number } | null;
}

export type CompletedSale = Sale & { receipt: Receipt };

export interface CompleteIn {
  clientTimestamp: string;
  receiptChannel: 'print' | 'whatsapp' | 'email';
}

export type PaymentIn =
  | { tenderType: 'cash'; tendered: string }
  | {
      tenderType: 'card' | 'upi';
      amount: string;
      status: 'pending';
    }
  | { tenderType: 'store_credit'; amount: string }
  | { tenderType: 'points'; points: number; otpChallengeId: string };

export interface PaymentResultIn {
  status: 'approved' | 'declined';
  terminalTxnRef?: string;
  cardLast4?: string;
  cardScheme?: string;
}

export interface ConsentIn {
  channel: 'whatsapp' | 'email' | 'sms';
  purpose: 'transactional' | 'marketing';
  granted: boolean;
}

export type CustomerIn =
  | { customerId: string }
  | { phone: string; firstName?: string; consents?: ConsentIn[]; consentTextVersion?: string };

// ---------- returns ----------
export type InspectionOutcome = 'resaleable' | 'damaged' | 'rejected';
export interface ReturnLineIn {
  originalSaleLineId: string;
  qty: number;
  reasonCode: string;
  note?: string;
  inspectionOutcome: InspectionOutcome;
}

export interface ReasonCode {
  id?: string;
  code: string;
  description: string;
  requiresNote: boolean;
}

// ---------- CRM membership ----------
export interface OtpChallenge {
  challengeId: string;
  expiresAt: string;
}
export interface MemberSummary {
  customer: {
    id: string;
    customerNo: string;
    firstName: string | null;
    lastName: string | null;
    phone: string;
  };
  membership: {
    id: string;
    memberNo: string;
    tierCode: string;
    tierName: string;
    isFoundingMember: boolean;
    status: string;
  } | null;
  points: { points: number; redeemValuePerPoint: string } | null;
}
export interface EnrolIn {
  phone: string;
  challengeId: string;
  code: string;
  firstName?: string;
  locationId?: string;
  consents: ConsentIn[];
}

// ---------- stock enquiry (AC-30) ----------
export interface GroupEnquiry {
  sku: { id: string; skuCode?: string; styleName?: string; colourName?: string; sizeCode?: string };
  totalFree: number;
  locations: {
    locationId: string;
    code: string;
    name: string;
    type: 'store' | 'warehouse';
    city: string | null;
    available: number;
    reserved: number;
    free: number;
    damaged: number;
    inTransit: number;
  }[];
}
export interface SimilarItem {
  skuId: string;
  skuCode?: string;
  styleCode?: string;
  styleName?: string;
  colourCode?: string;
  sizeCode?: string;
  basis: 'curated' | 'category_size';
  freeAtLocation: number | null;
  freeInGroup: number;
}

// ---------- WMS handheld ----------
export interface PutawayTask {
  id: string;
  taskNo: string;
  skuId: string | null;
  materialId: string | null;
  qty: string;
  qtyPutAway: string;
  qtyOpen: string;
  fromBinCode: string | null;
  suggestedBinCode: string | null;
  status: string;
}
export interface PickList {
  id: string;
  pickListNo: string;
  purpose: 'online' | 'transfer';
  status: string;
}
export interface PickTask {
  id: string;
  seq: number;
  skuId: string;
  skuCode: string | null;
  binCode: string | null;
  qtyToPick: number;
  qtyPicked: number;
  status: 'open' | 'picked' | 'short' | 'cancelled';
}
export type PickListDetail = PickList & { tasks: PickTask[]; allowedActions: string[] };

export interface CountPlan {
  id: string;
  countNo: string;
  locationId: string;
  countType: string;
  status: string;
}
export interface CountLine {
  id: string;
  skuId: string;
  binCode: string;
  countedQty: number | null;
}
export interface BinCount {
  planId: string;
  status: string;
  bin: { id: string; code: string };
  lines: CountLine[];
}

export interface WmsReceipt {
  id: string;
  receiptNo: string;
  sourceType: string;
  sourceRef: string | null;
  status: string;
}

// ---------- HR punch ----------
export interface PunchIn {
  direction: 'in' | 'out';
  locationId: string;
  deviceRef?: string;
}
export interface Punch {
  id: string;
  punchedAt: string;
  direction: 'in' | 'out';
  method: string;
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

// ---------- staff PIN sign-in (platform auth) ----------
export interface PinStaff {
  userId: string;
  displayName: string;
}

// ---------- held carts (modules/pos) ----------
export interface HeldSale {
  id: string;
  saleNo: string;
  heldAt: string;
  holdNote: string | null;
  grossAmount: Money;
  customerId: string | null;
  heldByName: string | null;
  lineCount: number;
  itemCount: number;
}

// ---------- store transfers and adjustments (modules/inv, /store/*) ----------
export interface StoreSkuFields {
  skuId: string;
  skuCode: string | null;
  styleName: string | null;
  colourName: string | null;
  sizeCode: string | null;
  barcode: string | null;
}
export interface IncomingTransfer {
  id: string;
  transferNo: string;
  fromLocationId: string;
  toLocationId: string;
  transferType: string;
  status: string;
  dispatchedAt: string | null;
}
export interface StoreTransferLine extends StoreSkuFields {
  id: string;
  lineNo: number;
  qtyRequested: number;
  qtyDispatched: number | null;
  qtyReceived: number | null;
  qtyVariance: number | null;
}
export interface StoreTransfer extends IncomingTransfer {
  lines: StoreTransferLine[];
}
export interface AdjustmentRequest {
  id: string;
  adjustmentNo: string;
  locationId: string;
  note: string | null;
  status: 'requested' | 'approved' | 'posted' | 'rejected';
  createdAt: string;
}
export interface AdjustmentLineIn {
  barcode: string;
  qtyDelta: number;
  stockStatus: 'available' | 'damaged';
}

// ---------- CTL exceptions (read as `/admin/ctl/exceptions`) ----------
export interface StoreException {
  id: string;
  exceptionType: string;
  title: string;
  severity: string;
  status: string;
  deadlineAt: string;
  ownerName: string;
  overdue: boolean;
  createdAt: string;
}
