import { useMemo } from 'react';
import { useApiClient } from '../../api/ApiProvider.js';
import type { ApiClient, Query } from '../../api/client.js';

/**
 * INV endpoints (apps/api/src/modules/inv/inv.controller.ts, /admin/inv/*). Shapes are the camelCase SQL rows the
 * services return plus the joined columns noted per type.
 */

interface Std {
  id: string;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

export type StockStatus = 'available' | 'quarantine' | 'damaged' | 'in_transit';
export const STOCK_STATUSES: StockStatus[] = ['available', 'quarantine', 'damaged', 'in_transit'];

/** inv.stock_balance + qty_free + bin_code. */
export interface StockBalance {
  id: string;
  itemType: 'sku' | 'material';
  skuId: string | null;
  materialId: string | null;
  locationId: string;
  binId: string;
  binCode: string;
  stockStatus: StockStatus;
  ownerLegalEntityId: string;
  qtyOnHand: string;
  qtyReserved: string;
  qtyFree: string;
  updatedAt: string;
}

/** GET stock/group-enquiry: one SKU at every stock-holding store and warehouse. */
export interface GroupEnquiry {
  sku: {
    id: string;
    skuCode: string;
    styleCode?: string;
    styleName?: string;
    colourCode?: string;
    colourName?: string;
    sizeCode?: string;
    barcode?: string | null;
  };
  totalFree: number;
  locations: {
    locationId: string;
    code: string;
    name: string;
    type: string;
    city: string | null;
    available: number;
    reserved: number;
    free: number;
    damaged: number;
    inTransit: number;
  }[];
}

/** inv.stock_movement. */
export interface StockMovement {
  id: string;
  movementNo: string;
  movementType: string;
  itemType: 'sku' | 'material';
  skuId: string | null;
  materialId: string | null;
  locationId: string;
  binId: string;
  stockStatus: StockStatus;
  ownerLegalEntityId: string;
  qty: string;
  uom: string;
  unitCost: string;
  value: string;
  currency: string;
  sourceType: string;
  sourceId: string;
  postedAt: string;
  businessDate: string;
}

export type TransferStatus =
  | 'draft'
  | 'approved'
  | 'picking'
  | 'dispatched'
  | 'received'
  | 'received_with_variance'
  | 'closed'
  | 'cancelled';
export const TRANSFER_STATUSES: TransferStatus[] = [
  'draft',
  'approved',
  'picking',
  'dispatched',
  'received',
  'received_with_variance',
  'closed',
  'cancelled',
];
export type TransferAction =
  'approve' | 'pick' | 'dispatch' | 'receive' | 'receive_with_variance' | 'close' | 'resolve' | 'cancel';
export interface Transfer extends Std {
  transferNo: string;
  fromLocationId: string;
  toLocationId: string;
  transferType: string;
  sourceType: string | null;
  sourceId: string | null;
  plannedDispatchDate: string | null;
  status: TransferStatus;
  note: string | null;
  approvedAt: string | null;
  dispatchedAt: string | null;
  receivedAt: string | null;
}
export interface TransferLine extends Std {
  transferId: string;
  lineNo: number;
  skuId: string;
  qtyRequested: number;
  qtyPicked: number | null;
  qtyDispatched: number | null;
  qtyReceived: number | null;
  qtyVariance: number | null;
  varianceReasonCodeId: string | null;
  varianceResolved: boolean;
}
export interface TransferDetail extends Transfer {
  lines: TransferLine[];
  allowedActions: TransferAction[];
}

export type CountStatus = 'planned' | 'in_progress' | 'counted' | 'reviewed' | 'posted' | 'cancelled';
export const COUNT_STATUSES: CountStatus[] = [
  'planned',
  'in_progress',
  'counted',
  'reviewed',
  'posted',
  'cancelled',
];
export type CountAction = 'start' | 'submit' | 'recount' | 'review' | 'post' | 'cancel';
export interface CountPlan extends Std {
  countNo: string;
  locationId: string;
  countType: 'section_weekly' | 'full_quarterly' | 'bin_cycle' | 'adhoc';
  scopeJson: { categoryIds?: string[]; binIds?: string[] };
  scheduledOn: string;
  status: CountStatus;
  approvalRequestId: string | null;
  startedAt: string | null;
  countedAt: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  postedAt: string | null;
}
export interface CountPlanDetail extends CountPlan {
  summary: {
    lines: number;
    counted: number;
    withVariance: number;
    netVariance: number;
    varianceValue: string;
  };
  allowedActions: CountAction[];
}
/**
 * inv.count_line + bin_code. Counters get blind lines: snapshotQty, movementsSinceSnapshot, variance and unitCost
 * are only present for users holding inv.count.review.
 */
export interface CountLine extends Std {
  planId: string;
  skuId: string;
  binId: string;
  binCode: string;
  snapshotQty?: number;
  countedQty: number | null;
  movementsSinceSnapshot?: number;
  variance?: number | null;
  unitCost?: string | null;
  recountRequested: boolean;
  countedAt: string | null;
}

export type AdjustmentStatus = 'requested' | 'approved' | 'posted' | 'rejected';
export interface Adjustment extends Std {
  adjustmentNo: string;
  locationId: string;
  reasonCodeId: string;
  note: string | null;
  requestedBy: string;
  approvalRequestId: string | null;
  status: AdjustmentStatus;
  approvedAt: string | null;
  postedAt: string | null;
}
export interface AdjustmentLine extends Std {
  adjustmentId: string;
  lineNo: number;
  itemType: 'sku' | 'material';
  skuId: string | null;
  materialId: string | null;
  binId: string | null;
  stockStatus: 'available' | 'quarantine' | 'damaged';
  qtyDelta: string;
  note: string | null;
}
export interface AdjustmentDetail extends Adjustment {
  lines: AdjustmentLine[];
  allowedActions: ('approve' | 'post' | 'reject')[];
}

type Body = Record<string, unknown>;

export function invEndpoints(api: ApiClient) {
  const base = '/admin/inv';
  return {
    stock: (q: Query = {}) => api.get<StockBalance[]>(`${base}/stock`, { query: q }),
    groupEnquiry: (q: { sku?: string; barcode?: string }) =>
      api.get<GroupEnquiry>(`${base}/stock/group-enquiry`, { query: q }),
    movements: (q: Query = {}) => api.get<StockMovement[]>(`${base}/movements`, { query: q }),

    transfers: (q: Query = {}) => api.get<Transfer[]>(`${base}/transfers`, { query: q }),
    transfer: (id: string) => api.get<TransferDetail>(`${base}/transfers/${id}`),
    transferAction: (id: string, action: 'approve' | 'cancel' | 'pick' | 'dispatch' | 'close') =>
      api.post<TransferDetail>(`${base}/transfers/${id}/${action}`, action === 'dispatch' ? {} : undefined),
    createTransfer: (b: Body) => api.post<TransferDetail>(`${base}/transfers`, b),
    receiveTransfer: (id: string, scans: { skuId: string; qty: number }[]) =>
      api.post<TransferDetail>(`${base}/transfers/${id}/receive`, { scans }),
    resolveTransferVariance: (id: string, b: { reasonCode: string; note: string }) =>
      api.post<TransferDetail>(`${base}/transfers/${id}/resolve-variance`, b),

    countPlans: (q: Query = {}) => api.get<CountPlan[]>(`${base}/count-plans`, { query: q }),
    countPlan: (id: string) => api.get<CountPlanDetail>(`${base}/count-plans/${id}`),
    countLines: (id: string) => api.get<CountLine[]>(`${base}/count-plans/${id}/lines`),
    createCountPlan: (b: Body) => api.post<CountPlan>(`${base}/count-plans`, b),
    countAction: (id: string, action: 'start' | 'post' | 'cancel') =>
      api.post<CountPlanDetail>(`${base}/count-plans/${id}/${action}`),
    submitCounts: (id: string) => api.post<CountPlanDetail>(`${base}/count-plans/${id}/submit-counts`, {}),
    reviewCount: (id: string, note?: string) =>
      api.post<CountPlanDetail>(`${base}/count-plans/${id}/review`, note ? { note } : {}),
    requestRecount: (id: string, lineIds: string[]) =>
      api.post<CountPlanDetail>(`${base}/count-plans/${id}/request-recount`, { lineIds }),

    adjustments: (q: Query = {}) => api.get<Adjustment[]>(`${base}/adjustments`, { query: q }),
    adjustment: (id: string) => api.get<AdjustmentDetail>(`${base}/adjustments/${id}`),
    requestAdjustment: (b: Body) => api.post<AdjustmentDetail>(`${base}/adjustments`, b),
    approveAdjustment: (id: string, comment?: string) =>
      api.post<AdjustmentDetail>(`${base}/adjustments/${id}/approve`, comment ? { comment } : {}),
    rejectAdjustment: (id: string, comment: string) =>
      api.post<AdjustmentDetail>(`${base}/adjustments/${id}/reject`, { comment }),
    postAdjustment: (id: string) => api.post<AdjustmentDetail>(`${base}/adjustments/${id}/post`),
  };
}

export function useInvApi() {
  const client = useApiClient();
  return useMemo(() => invEndpoints(client), [client]);
}
