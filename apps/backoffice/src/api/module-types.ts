/**
 * Response shapes of business-module endpoints (apps/api/src/modules/{pim,ctl,src,dev}). Field names follow the
 * API's camelCase output of the underlying rows plus the joined columns each query adds.
 */

interface Std {
  id: string;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

// ---------------------------------------------------------------- PIM

export interface Season extends Std {
  code: string;
  name: string;
  startDate: string;
  endDate: string;
}
export interface Category extends Std {
  parentId: string | null;
  code: string;
  name: string;
  path: string;
  level?: number;
}
export interface SizeScale extends Std {
  code: string;
  name: string;
  sizes: { id: string; code: string; label: string; sortOrder: number }[];
}
export interface Colour extends Std {
  code: string;
  name: string;
  colourFamily: string | null;
  hex: string | null;
}

export type StyleStatus = 'draft' | 'in_development' | 'approved' | 'active' | 'discontinued';
export type StyleAction = 'start_development' | 'approve' | 'activate' | 'discontinue' | 'reopen';
export interface StyleListItem extends Std {
  styleCode: string;
  name: string;
  categoryId: string;
  gender: 'men' | 'women' | 'unisex' | 'na';
  seasonId: string;
  collectionId: string | null;
  sizeScaleId: string;
  hsnCodeId: string | null;
  description: string | null;
  careInstructions: string | null;
  isApparel: boolean;
  referencedAt: string | null;
  status: StyleStatus;
  categoryCode: string;
  seasonCode?: string;
  sizeScaleCode: string;
  hsnCode: string | null;
  colourCount?: number;
}
export interface StyleColour extends Std {
  styleId: string;
  colourId: string;
  code: string;
  dropReleaseId: string | null;
  bulkApproved: boolean;
  bulkApprovedAt: string | null;
  firstPoApprovedAt: string | null;
  status: 'draft' | 'active' | 'discontinued';
  colourCode: string;
  colourName: string;
}
export interface Sku extends Std {
  styleColourId: string;
  sizeId: string;
  skuCode: string;
  unitWeightKg: string | null;
  hasActivity: boolean;
  status: 'active' | 'blocked' | 'discontinued';
  sizeCode: string;
  sortOrder: number;
  styleColourCode: string;
  primaryBarcode: string | null;
}
/** PIM skuInfo row (barcode lookup). */
export interface SkuInfo {
  id: string;
  skuCode: string;
  status: string;
  styleId: string;
  styleCode: string;
  styleName: string;
  colourCode: string;
  colourName: string;
  sizeCode: string;
  barcode: string | null;
}

export interface StyleDetail extends StyleListItem {
  allowedActions: StyleAction[];
  colours: StyleColour[];
  skus: Sku[];
  technologies: { id: string; code: string; name: string }[];
}

export type MaterialType = 'fabric' | 'trim' | 'label' | 'packaging' | 'other';
export interface Material extends Std {
  materialCode: string;
  name: string;
  materialType: MaterialType;
  composition: string | null;
  construction: string | null;
  widthCm: string | null;
  gsm: string | null;
  colourId: string | null;
  baseUom: string;
  defaultSupplierId: string | null;
  attributes: Record<string, unknown>;
  status: 'active' | 'inactive';
  technologies?: string[] | { id: string; code: string; name: string }[];
}
export interface MaterialDetail extends Material {
  technologies: { id: string; code: string; name: string }[];
  conversions: { id: string; fromUom: string; toUom: string; factor: string }[];
}

export interface PriceList extends Std {
  code: string;
  name: string;
  listType: 'retail' | 'member';
  currency: string;
  pricesIncludeTax: boolean;
}
export type PriceChangeStatus = 'draft' | 'pending_approval' | 'approved' | 'rejected' | 'cancelled';
export interface PriceChange extends Std {
  docNo: string;
  priceListId: string;
  priceListCode: string;
  reason: string | null;
  validFrom: string;
  status: PriceChangeStatus;
  approvalRequestId: string | null;
  lineCount?: number;
}
export interface PriceChangeLine {
  id: string;
  priceChangeId: string;
  lineNo: number;
  styleColourId: string | null;
  skuId: string | null;
  price: string;
  mrp: string | null;
}
export interface PriceChangeDetail extends PriceChange {
  lines: PriceChangeLine[];
}

// ---------------------------------------------------------------- CTL

export type ExceptionStatus = 'open' | 'acknowledged' | 'resolved' | 'closed';
export type Severity = 'low' | 'medium' | 'high' | 'critical';
export interface ExceptionItem extends Std {
  exceptionNo: string;
  exceptionType: string;
  sourceType: string;
  sourceId: string;
  title: string;
  severity: Severity;
  legalEntityId: string | null;
  locationId: string | null;
  ownerUserId: string;
  ownerName?: string | null;
  deadlineAt: string;
  status: ExceptionStatus;
  data: Record<string, unknown>;
  resolutionNote: string | null;
  resolvedAt: string | null;
  escalatedAt: string | null;
  closedAt: string | null;
  overdue?: boolean;
}
export interface ExceptionEvent {
  id: string;
  exceptionId: string;
  event: string;
  byUserId: string | null;
  byName: string | null;
  at: string;
  data: Record<string, unknown>;
}
export interface ExceptionDetail extends ExceptionItem {
  events: ExceptionEvent[];
}

// ---------------------------------------------------------------- SRC

export type PoStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'issued'
  | 'in_production'
  | 'partially_shipped'
  | 'shipped'
  | 'closed'
  | 'cancelled';
export interface PurchaseOrder extends Std {
  poNo: string;
  legalEntityId: string;
  supplierId: string;
  contractId: string | null;
  poType: 'finished_goods' | 'material' | 'service';
  sourcingModel: string | null;
  poDate: string;
  currency: string;
  incoterm: string | null;
  shipToLocationId: string;
  exFactoryDate: string | null;
  totalAmount: string;
  revisionNo: number;
  notes: string | null;
  status: PoStatus;
  approvalRequestId: string | null;
  supplierCode?: string;
  supplierName?: string;
  lineCount?: number;
}
export interface PoLine extends Std {
  poId: string;
  lineNo: number;
  skuId: string | null;
  styleColourId: string | null;
  materialId: string | null;
  description: string | null;
  qtyOrdered: string;
  uom: string;
  unitPrice: string;
  exFactoryDate: string | null;
  qtyReleased: string;
  qtyShipped: string;
  qtyReceived: string;
  qtyCancelled: string;
  qtyOpen: string;
  status: string;
  skuCode: string | null;
  sizeCode: string | null;
  sizeSort: number | null;
  styleColourCode: string | null;
  materialCode: string | null;
  materialName: string | null;
}
export interface PurchaseOrderDetail extends PurchaseOrder {
  allowedActions: string[];
  lines: PoLine[];
  revisions: { id: string; revisionNo: number; status: string; createdAt: string }[];
}

export type SupplierStatus = 'prospect' | 'approved' | 'blocked' | 'inactive';
export const SUPPLIER_TYPES = [
  'factory',
  'mill',
  'trim_supplier',
  'forwarder',
  'carrier',
  'customs_broker',
  'courier',
  'service',
] as const;
export interface Supplier extends Std {
  supplierCode: string;
  legalName: string;
  supplierType: (typeof SUPPLIER_TYPES)[number];
  countryCode: string;
  currency: string;
  paymentTermId: string | null;
  paymentTermCode?: string | null;
  taxId: string | null;
  defaultIncoterm: string | null;
  sourcingModelDefault: string | null;
  email: string | null;
  status: SupplierStatus;
  legacyCapture: boolean;
}
/** Masked bank account (account number and IBAN show the last 4 digits only). */
export interface SupplierBankMasked {
  id: string;
  supplierId: string;
  bankName: string;
  accountName: string | null;
  accountNoMasked: string;
  swiftBic: string | null;
  ibanMasked: string | null;
  currency: string;
  status: 'active' | 'pending_verification' | string;
  requestedBy: string | null;
  approvalRequestId: string | null;
  verifiedBy: string | null;
  verifiedAt: string | null;
}
export interface SupplierBankRevealed extends SupplierBankMasked {
  accountNo: string;
  iban: string | null;
}
export interface SupplierBank {
  active: SupplierBankMasked | null;
  pending: SupplierBankMasked | null;
}
export interface SupplierSite extends Std {
  supplierId: string;
  name: string;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  postalCode: string | null;
  countryCode: string;
  locationId: string | null;
  status: string;
}
export interface SupplierContact extends Std {
  supplierId: string;
  name: string;
  email: string | null;
  phone: string | null;
  role: string | null;
  isPrimary: boolean;
}
export interface SupplierDetail extends Supplier {
  sites: SupplierSite[];
  contacts: SupplierContact[];
  sourcingModels: { id: string; styleId: string; sourcingModel: string }[];
  bankAccount: SupplierBank;
}
export interface PaymentTerm extends Std {
  code: string;
  description: string;
  lines: { seq: number; percent: string; trigger: string; daysAfter: number }[];
}

export type ContractStatus = 'draft' | 'active' | 'expired' | 'terminated';
export interface Contract extends Std {
  supplierId: string;
  contractNo: string;
  startDate: string;
  endDate: string;
  ownerUserId: string;
  penaltyBasis: 'per_day' | 'per_week' | 'none';
  penaltyRatePct: string | null;
  penaltyCapPct: string | null;
  graceDays: number;
  qualityClauses: string | null;
  termsFileId: string | null;
  status: ContractStatus;
  reminderSentAt: string | null;
  supplierCode?: string;
  supplierName?: string;
  daysToEnd?: number;
}
export interface ContractDetail extends Contract {
  allowedActions: ('activate' | 'expire' | 'terminate')[];
}

// ---------------------------------------------------------------- DEV

export interface TechPack extends Std {
  styleId: string;
  versionNo: number;
  status: 'draft' | 'released' | 'superseded';
  basedOnId: string | null;
  notes: string | null;
  releasedAt: string | null;
  releasedBy: string | null;
  releasedByName?: string | null;
  pomCount?: number;
  bomLineCount?: number;
}
export interface MeasurementSpec {
  sizes: { id: string; code: string }[];
  points: {
    id: string;
    pomCode: string;
    description: string;
    toleranceMinusCm: string;
    tolerancePlusCm: string;
    values: Record<string, string>;
  }[];
}
export interface BomLine extends Std {
  materialId: string;
  styleColourId: string | null;
  placement: string | null;
  consumptionPerUnit: string | null;
  uom: string | null;
  wastagePct: string | null;
  suppliedBy: string | null;
  notes: string | null;
  materialCode: string;
  materialName: string;
  materialType: string;
  styleColourCode: string | null;
}
export interface TechPackDetail extends TechPack {
  allowedActions: string[];
  measurements: MeasurementSpec;
  bom: BomLine[];
  attachments: unknown[];
}

export type SampleStatus =
  'requested' | 'received' | 'under_review' | 'approved' | 'changes_required' | 'rejected';
export interface Sample extends Std {
  sampleNo: string;
  styleColourId: string;
  supplierId: string;
  sampleType: 'proto' | 'fit' | 'pre_production';
  gatesBulk: boolean;
  techPackId: string;
  quantity: number;
  requestedOn: string;
  dueOn: string | null;
  receivedOn: string | null;
  status: SampleStatus;
  instructions: string | null;
  styleId?: string;
  techPackVersion?: number;
  daysOutstanding?: number | null;
  overdue?: boolean;
  designerDecision?: string | null;
  founderDecision?: string | null;
}
export interface SampleDetail extends Sample {
  allowedActions: string[];
  reviews: {
    id: string;
    reviewerRole: 'designer' | 'founder';
    reviewerName: string;
    decision: string;
    comments: string | null;
    reviewedAt: string;
  }[];
  comments: { id: string; body: string; byName: string | null; at: string }[];
  photos: unknown[];
}
