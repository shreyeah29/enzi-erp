import { useMemo } from 'react';
import { useApiClient } from '../../api/ApiProvider.js';
import type { ApiClient, Query } from '../../api/client.js';

/** Response shapes of apps/api/src/modules/lgx (camelCase of lgx.* rows plus joined columns). */

interface Std {
  id: string;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

export type ShipmentStatus =
  | 'planned'
  | 'booked'
  | 'departed'
  | 'arrived'
  | 'customs_cleared'
  | 'received'
  | 'costed'
  | 'closed'
  | 'cancelled';
export type ShipmentAction =
  'book' | 'depart' | 'arrive' | 'clear' | 'receive' | 'finalise' | 'close' | 'cancel';

export const SHIPMENT_STATUSES: ShipmentStatus[] = [
  'planned',
  'booked',
  'departed',
  'arrived',
  'customs_cleared',
  'received',
  'costed',
  'closed',
  'cancelled',
];

export interface Shipment extends Std {
  shipmentNo: string;
  mode: 'sea' | 'air' | 'courier';
  isUrgent: boolean;
  originCountry: string | null;
  originPort: string | null;
  destinationPort: string | null;
  destinationLocationId: string;
  inTransitLocationId: string;
  forwarderSupplierId: string | null;
  carrierSupplierId: string | null;
  customsBrokerSupplierId: string | null;
  bookingRef: string | null;
  blAwbNo: string | null;
  etd: string | null;
  eta: string | null;
  atd: string | null;
  ata: string | null;
  buyerLegalEntityId: string;
  importerLegalEntityId: string;
  status: ShipmentStatus;
  notes: string | null;
  lateFlaggedAt: string | null;
  totalQty?: number;
  lineCount?: number;
}

export interface ShipmentLine extends Std {
  shipmentId: string;
  lineNo: number;
  poId: string;
  poNo: string;
  poLineId: string;
  skuId: string;
  skuCode: string;
  qtyShipped: number;
  cartons: number | null;
  grossWeightKg: string | null;
  netWeightKg: string | null;
  fobUnitPrice: string;
  fobValue: string;
  fobCurrency: string;
  importerUnitCost: string | null;
  qtyReceived: number;
  qtyDamaged: number;
}

export interface ShipmentDocument extends Std {
  shipmentId: string;
  docType: string;
  docNo: string;
  docDate: string;
  fileId: string;
  note: string | null;
}

export interface ShipmentEvent extends Std {
  eventCode: string;
  eventAt: string;
  locationText: string | null;
  note: string | null;
  revisedEta: string | null;
}

export interface CustomsEntry extends Std {
  shipmentId: string;
  billOfEntryNo: string;
  beDate: string;
  portCode: string;
  assessableValueInr: string;
  customsFxRate: string | null;
  bcdAmount: string;
  swsAmount: string;
  igstAmount: string;
  otherDutyAmount: string;
  igstRecoverable: boolean;
  dutyPaidOn: string | null;
  clearedOn: string | null;
  clearedAt: string | null;
}

export interface ShipmentDetail extends Shipment {
  lines: ShipmentLine[];
  totals: { qtyShipped: number; cartons: number; grossWeightKg: string };
  documents: ShipmentDocument[];
  documentChecklist: { docType: string; present: boolean }[];
  missingDocuments: string[];
  events: ShipmentEvent[];
  customsEntry: CustomsEntry | null;
  allowedActions: ShipmentAction[];
}

export interface CostCharge extends Std {
  shipmentId: string;
  chargeType: string;
  amount: string;
  currency: string;
  chargeDate: string;
  amountInr: string | null;
  payerLegalEntityId: string;
  allocationBasis: 'weight' | 'value' | 'qty';
  isRecoverableTax: boolean;
  status: 'estimated' | 'actual' | 'waived';
  source: 'manual' | 'customs_entry';
  waiveNote: string | null;
  isAdjustment: boolean;
  postedAt: string | null;
  note: string | null;
}

export interface LandedCostPreview {
  currency: string;
  total: string;
  charges: {
    chargeId: string;
    chargeType: string;
    basis: string;
    amount: string;
    currency: string;
    fxRate: string;
    amountInr: string;
  }[];
  lines: {
    shipmentLineId: string;
    skuId: string;
    qtyShipped: number;
    landedCost: string;
    unitCostBefore: string | null;
    unitCostAfter: string | null;
  }[];
}

export interface LandedCostView {
  shipmentId: string;
  shipmentNo: string;
  status: ShipmentStatus;
  charges: CostCharge[];
  expectedChargeTypes: string[];
  blockers: { estimated: number; missing: string[] };
  allocations: {
    id: string;
    chargeType: string;
    lineNo: number;
    skuId: string;
    amountInr?: string;
    amount?: string;
  }[];
  preview: LandedCostPreview | null;
  previewError: { code: string; message: string } | null;
}

export type DiscrepancyStatus = 'open' | 'claimed' | 'settled' | 'written_off' | 'supplier_credit';
export type DiscrepancyAction = 'claim' | 'settle' | 'write_off' | 'supplier_credit';
export interface Discrepancy extends Std {
  shipmentId: string;
  shipmentLineId: string;
  discrepancyType: 'short' | 'damaged' | 'excess';
  qty: number;
  sourceType: string | null;
  note: string | null;
  carrierClaimNo: string | null;
  claimAmount: string | null;
  claimCurrency: string | null;
  settledAmount: string | null;
  status: DiscrepancyStatus;
  resolutionNote: string | null;
  resolvedAt: string | null;
  exceptionId: string | null;
  shipmentNo?: string;
  skuId?: string;
  qtyShipped?: number;
}
export interface DiscrepancyDetail extends Discrepancy {
  photos: unknown[];
  allowedActions: DiscrepancyAction[];
}

export const DOC_TYPES = [
  'commercial_invoice',
  'packing_list',
  'bl_awb',
  'certificate_of_origin',
  'bill_of_entry',
  'insurance_certificate',
  'inspection_certificate',
] as const;
export const CHARGE_TYPES = [
  'freight',
  'insurance',
  'clearance',
  'duty_bcd',
  'duty_sws',
  'import_igst',
  'other',
] as const;

type Body = Record<string, unknown>;

export function lgxApi(api: ApiClient) {
  const base = '/admin/lgx';
  return {
    shipments: (q: Query = {}) => api.get<Shipment[]>(`${base}/shipments`, { query: q }),
    shipment: (id: string) => api.get<ShipmentDetail>(`${base}/shipments/${id}`),
    shipmentAction: (id: string, action: 'book' | 'depart' | 'arrive', b: Body = {}) =>
      api.post<ShipmentDetail>(`${base}/shipments/${id}/${action}`, b),
    cancel: (id: string, note: string) =>
      api.post<ShipmentDetail>(`${base}/shipments/${id}/cancel`, { note }),
    addDocument: (id: string, b: Body) => api.post<unknown>(`${base}/shipments/${id}/documents`, b),
    upsertCustomsEntry: (id: string, b: Body) =>
      api.request<CustomsEntry>('PUT', `${base}/shipments/${id}/customs-entry`, { body: b }),
    clearCustoms: (id: string, clearedOn?: string) =>
      api.post<unknown>(`${base}/shipments/${id}/clear-customs`, clearedOn ? { clearedOn } : {}),
    landedCost: (id: string) => api.get<LandedCostView>(`${base}/shipments/${id}/landed-cost`),
    addCharge: (id: string, b: Body) => api.post<CostCharge>(`${base}/shipments/${id}/charges`, b),
    waiveCharge: (chargeId: string, note: string) =>
      api.post<CostCharge>(`${base}/charges/${chargeId}/waive`, { note }),
    finalise: (id: string) => api.post<unknown>(`${base}/shipments/${id}/finalise-landed-cost`),
    discrepancies: (q: Query = {}) => api.get<Discrepancy[]>(`${base}/discrepancies`, { query: q }),
    discrepancy: (id: string) => api.get<DiscrepancyDetail>(`${base}/discrepancies/${id}`),
    createDiscrepancy: (shipmentId: string, b: Body) =>
      api.post<DiscrepancyDetail>(`${base}/shipments/${shipmentId}/discrepancies`, b),
    claim: (id: string, b: Body) => api.post<DiscrepancyDetail>(`${base}/discrepancies/${id}/claim`, b),
    settle: (id: string, b: Body) => api.post<DiscrepancyDetail>(`${base}/discrepancies/${id}/settle`, b),
    writeOff: (id: string, note: string) =>
      api.post<DiscrepancyDetail>(`${base}/discrepancies/${id}/write-off`, { note }),
    supplierCredit: (id: string, note: string) =>
      api.post<DiscrepancyDetail>(`${base}/discrepancies/${id}/supplier-credit`, { note }),
  };
}

export function useLgxApi() {
  const client = useApiClient();
  return useMemo(() => lgxApi(client), [client]);
}
