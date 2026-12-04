import { useMemo } from 'react';
import { useApiClient } from '../../api/ApiProvider.js';
import type { ApiClient, Query } from '../../api/client.js';

/** WMS endpoints (apps/api/src/modules/wms/wms.controller.ts, /admin/wms/*). */

interface Std {
  id: string;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

export type ReceiptStatus = 'open' | 'receiving' | 'completed' | 'completed_with_variance';
export const RECEIPT_STATUSES: ReceiptStatus[] = [
  'open',
  'receiving',
  'completed',
  'completed_with_variance',
];

/** wms.inbound_receipt (+ lineCount, openDiscrepancies on lists). */
export interface Receipt extends Std {
  receiptNo: string;
  locationId: string;
  sourceType: 'shipment' | 'transfer' | 'customer_return' | 'rto' | 'material_po';
  sourceId: string;
  sourceRef: string | null;
  inTransitLocationId: string | null;
  expectedCartons: number | null;
  status: ReceiptStatus;
  inspectionStatus: 'pending' | 'released';
  note: string | null;
  completedAt: string | null;
  releasedAt: string | null;
  lineCount?: number;
  openDiscrepancies?: number;
}
export interface ReceiptLine extends Std {
  receiptId: string;
  lineNo: number;
  skuId: string | null;
  skuCode: string | null;
  materialId: string | null;
  poLineId: string | null;
  qtyExpected: string;
  qtyReceived: string;
  qtyDamaged: string;
  qtyExcess: string;
  qtyShort: string;
  qtyReleased: string;
  qtyRejected: string;
}
export interface Discrepancy extends Std {
  discrepancyNo: string;
  receiptId: string;
  receiptLineId: string;
  discrepancyType: 'short' | 'damaged' | 'excess';
  qty: string;
  status: 'open' | 'resolved';
  exceptionId: string | null;
  resolutionReasonCode: string | null;
  resolutionNote: string | null;
  resolvedAt: string | null;
  photos?: unknown[];
  /** Joined on the discrepancy list. */
  receiptNo?: string;
  locationId?: string;
  skuId?: string | null;
  materialId?: string | null;
}
export interface ReceiptDetail extends Receipt {
  scannedUnits: string;
  scannedCartons: number;
  lines: ReceiptLine[];
  discrepancies: Discrepancy[];
  allowedActions: ('scan' | 'complete' | 'complete_with_variance')[];
}

/** wms.putaway_task + qty_open, from/suggested bin codes. */
export interface PutawayTask extends Std {
  taskNo: string;
  locationId: string;
  receiptLineId: string | null;
  skuId: string | null;
  materialId: string | null;
  fromBinId: string;
  fromBinCode: string | null;
  fromStatus: 'quarantine' | 'available';
  suggestedBinId: string | null;
  suggestedBinCode: string | null;
  qty: string;
  qtyPutAway: string;
  qtyOpen: string;
  assignedTo: string | null;
  status: 'open' | 'completed' | 'cancelled';
  completedAt: string | null;
}

export type PickStatus = 'open' | 'in_progress' | 'completed' | 'cancelled';
export interface PickList extends Std {
  pickListNo: string;
  locationId: string;
  purpose: 'online' | 'transfer';
  sourceType: string | null;
  sourceId: string | null;
  assignedTo: string | null;
  status: PickStatus;
  startedAt: string | null;
  completedAt: string | null;
  taskCount?: number;
  qtyToPick?: number;
  qtyPicked?: number;
}
export interface PickTask extends Std {
  seq: number;
  sourceType: string;
  sourceId: string;
  sourceLineId: string;
  skuId: string;
  skuCode: string | null;
  binId: string;
  binCode: string | null;
  qtyToPick: number;
  qtyPicked: number;
  pickedAt: string | null;
  status: 'open' | 'picked' | 'short' | 'cancelled';
}
export interface PickListDetail extends PickList {
  tasks: PickTask[];
  allowedActions: ('start' | 'complete' | 'cancel')[];
}

export type PackageStatus = 'packed' | 'dispatched' | 'cancelled';
export interface Package extends Std {
  packageNo: string;
  locationId: string;
  packageType: 'parcel' | 'carton';
  pickListId: string;
  fulfilmentId: string | null;
  transferOrderId: string | null;
  weightKg: string | null;
  dimsCm: string | null;
  courierCode: string | null;
  courierAwb: string | null;
  labelFileId: string | null;
  manifestId: string | null;
  status: PackageStatus;
  dispatchedAt: string | null;
  units?: number;
}
export interface PackageDetail extends Package {
  lines: { id: string; skuId: string; skuCode: string | null; sourceLineId: string; qty: number }[];
}

export interface Manifest extends Std {
  manifestNo: string;
  locationId: string;
  courierCode: string;
  fileId: string | null;
  packageCount: number;
  handedOverAt: string | null;
}
export interface ManifestDetail extends Manifest {
  packages: Package[];
}

type Body = Record<string, unknown>;

export function wmsEndpoints(api: ApiClient) {
  const base = '/admin/wms';
  return {
    receipts: (q: Query = {}) => api.get<Receipt[]>(`${base}/receipts`, { query: q }),
    receipt: (id: string) => api.get<ReceiptDetail>(`${base}/receipts/${id}`),
    completeReceipt: (id: string, note?: string) =>
      api.post<ReceiptDetail>(`${base}/receipts/${id}/complete`, note ? { note } : {}),
    releaseReceipt: (id: string, lines: { lineId: string; qtyRejected: string }[]) =>
      api.post<ReceiptDetail>(`${base}/receipts/${id}/release`, { lines }),
    discrepancies: (q: Query = {}) => api.get<Discrepancy[]>(`${base}/discrepancies`, { query: q }),
    resolveDiscrepancy: (id: string, b: { reasonCode: string; note: string }) =>
      api.post<Discrepancy>(`${base}/discrepancies/${id}/resolve`, b),

    putawayTasks: (q: Query) => api.get<PutawayTask[]>(`${base}/putaway-tasks`, { query: q }),
    assignPutaway: (id: string, userId: string) =>
      api.post<PutawayTask>(`${base}/putaway-tasks/${id}/assign`, { userId }),
    confirmPutaway: (id: string, b: Body) => api.post<PutawayTask>(`${base}/putaway-tasks/${id}/confirm`, b),

    pickLists: (q: Query = {}) => api.get<PickList[]>(`${base}/pick-lists`, { query: q }),
    pickList: (id: string) => api.get<PickListDetail>(`${base}/pick-lists/${id}`),
    assignPick: (id: string, userId: string) =>
      api.post<PickListDetail>(`${base}/pick-lists/${id}/assign`, { userId }),
    pickAction: (id: string, action: 'complete' | 'cancel') =>
      api.post<PickListDetail>(`${base}/pick-lists/${id}/${action}`),
    createTransferPick: (transferId: string) =>
      api.post<PickListDetail>(`${base}/pick-lists`, { purpose: 'transfer', transferId }),

    packages: (q: Query = {}) => api.get<Package[]>(`${base}/packages`, { query: q }),
    package: (id: string) => api.get<PackageDetail>(`${base}/packages/${id}`),
    labelPackage: (id: string, b: { courierCode?: string; courierAwb?: string }) =>
      api.post<PackageDetail>(`${base}/packages/${id}/label`, b),
    packageAction: (id: string, action: 'dispatch' | 'cancel') =>
      api.post<PackageDetail>(`${base}/packages/${id}/${action}`),

    manifests: (q: Query = {}) => api.get<Manifest[]>(`${base}/manifests`, { query: q }),
    manifest: (id: string) => api.get<ManifestDetail>(`${base}/manifests/${id}`),
    createManifest: (b: { locationId: string; courierCode: string; packageIds: string[] }) =>
      api.post<ManifestDetail>(`${base}/manifests`, b),
  };
}

export function useWmsApi() {
  const client = useApiClient();
  return useMemo(() => wmsEndpoints(client), [client]);
}
