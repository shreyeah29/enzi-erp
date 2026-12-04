import { useMemo } from 'react';
import { useApiClient } from '../../api/ApiProvider.js';
import type { ApiClient, Query } from '../../api/client.js';

/** Response shapes of apps/api/src/modules/qa (camelCase of qa.* rows plus joined columns). */

interface Std {
  id: string;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

export type InspectionStatus = 'planned' | 'in_progress' | 'submitted' | 'closed' | 'cancelled';
export type InspectionResult = 'pending' | 'pass' | 'fail';
export type DispositionOutcome = 'send_back_to_supplier' | 'rework' | 'special_use';

export interface Inspection extends Std {
  inspectionNo: string;
  inspectionType: 'material' | 'inline' | 'final' | 'receipt' | 're_inspection';
  parentInspectionId: string | null;
  rootInspectionType: string;
  poId: string;
  supplierId: string;
  legalEntityId: string;
  locationId: string | null;
  actualProductionSite: string | null;
  inspectorUserId: string;
  inspectorKind: string;
  samplingPlanId: string;
  lotQty: number;
  codeLetter: string;
  sampleSize: number;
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
  scheduledOn: string | null;
  performedAt: string | null;
  computedResult: InspectionResult;
  result: InspectionResult;
  resultOverriddenAt: string | null;
  overrideReason: string | null;
  releasedAt: string | null;
  status: InspectionStatus;
  notes: string | null;
  inspectorName?: string;
  disposition?: DispositionOutcome | null;
}

export interface Disposition extends Std {
  inspectionId: string;
  outcome: DispositionOutcome;
  status: 'decided' | 'pending_approval' | 'approved' | 'rejected';
  decidedAt: string;
  approvalRequestId: string | null;
  note: string | null;
}

export interface InspectionDetail extends Omit<Inspection, 'disposition'> {
  allowedActions: ('start' | 'submit' | 'close' | 'cancel')[];
  failedClasses: string[];
  lots: {
    id: string;
    poLineId: string;
    skuId: string | null;
    lotQty: number;
    releasedQty: number;
  }[];
  defects: {
    id: string;
    defectCode: string;
    defectName: string;
    defectClass: 'minor' | 'major' | 'critical';
    qty: number;
    note: string | null;
  }[];
  measurements: {
    id: string;
    poLineId: string;
    pieceNo: number;
    pomCode: string;
    measuredCm: string;
    withinTolerance?: boolean;
  }[];
  disposition: Disposition | null;
  reInspections: { id: string; inspectionNo: string; status: InspectionStatus; result: InspectionResult }[];
  photos: unknown[];
}

export interface SamplingPlan extends Std {
  code: string;
  name: string;
  aql: string;
  aqlMinor: string;
  inspectionLevel: string;
  acceptCritical: number;
  isDefault: boolean;
  status: 'active' | 'inactive';
}
export interface SamplingPlanDetail extends SamplingPlan {
  bands: {
    id: string;
    lotMin: number;
    lotMax: number | null;
    codeLetter: string;
    sampleSize: number;
    acceptMajor: number;
    rejectMajor: number;
    acceptMinor: number;
    rejectMinor: number;
    acceptCritical: number;
  }[];
}

type Body = Record<string, unknown>;

export function qaApi(api: ApiClient) {
  const base = '/admin/qa';
  return {
    inspections: (q: Query = {}) => api.get<Inspection[]>(`${base}/inspections`, { query: q }),
    inspection: (id: string) => api.get<InspectionDetail>(`${base}/inspections/${id}`),
    release: (id: string, b: Body = {}) => api.post<unknown>(`${base}/inspections/${id}/release`, b),
    dispose: (id: string, b: { outcome: DispositionOutcome; note?: string }) =>
      api.post<unknown>(`${base}/inspections/${id}/dispose`, b),
    override: (id: string, b: { result: 'pass' | 'fail'; reason: string }) =>
      api.post<unknown>(`${base}/inspections/${id}/override-result`, b),
    reInspect: (id: string, b: Body = {}) => api.post<unknown>(`${base}/inspections/${id}/re-inspect`, b),
    cancel: (id: string, reason: string) => api.post<unknown>(`${base}/inspections/${id}/cancel`, { reason }),
    plans: () => api.get<SamplingPlan[]>(`${base}/sampling-plans`),
    plan: (id: string) => api.get<SamplingPlanDetail>(`${base}/sampling-plans/${id}`),
    createPlan: (b: Body) => api.post<SamplingPlan>(`${base}/sampling-plans`, b),
    updatePlan: (id: string, b: Body, rowVersion: number) =>
      api.patch<SamplingPlan>(`${base}/sampling-plans/${id}`, b, { ifMatch: rowVersion }),
  };
}

export function useQaApi() {
  const client = useApiClient();
  return useMemo(() => qaApi(client), [client]);
}
