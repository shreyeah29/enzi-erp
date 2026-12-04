import { useMemo } from 'react';
import { useApiClient } from '../../api/ApiProvider.js';
import type { ApiClient, Query } from '../../api/client.js';

/** Response shapes of apps/api/src/modules/rpl (camelCase of the rpl.* rows plus the joined columns). */
interface Std {
  id: string;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

export interface StockNorm extends Std {
  locationId: string;
  skuId: string;
  minQty: number;
  maxQty: number;
  validFrom: string;
  setBy: string | null;
}

export type RunStatus = 'proposed' | 'approved' | 'converted' | 'discarded';
export interface ReplenishmentRun extends Std {
  runNo: string;
  runAt: string;
  trigger: 'scheduled' | 'manual';
  sourceLocationId: string;
  rankingWindowDays: number;
  status: RunStatus;
  note: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  convertedAt: string | null;
  lineCount?: number;
  proposedUnits?: number;
}
export interface ReplenishmentLine extends Std {
  runId: string;
  locationId: string;
  skuId: string;
  styleId: string | null;
  onHand: number;
  inTransit: number;
  minQty: number;
  maxQty: number;
  needQty: number;
  warehouseFree: number;
  salesRank: number;
  unitsSoldWindow: number;
  styleUnitsSoldWindow: number;
  proposedQty: number;
  approvedQty: number | null;
  reasonTrace: { shortage?: boolean; rule?: string; [k: string]: unknown };
  transferId: string | null;
}
export interface ReplenishmentRunDetail extends ReplenishmentRun {
  lines: ReplenishmentLine[];
  allowedActions: ('approve' | 'convert' | 'discard')[];
}
export interface RunSummary {
  runId: string;
  runNo: string;
  status: RunStatus;
  stores: {
    locationId: string;
    lines: number;
    need: number;
    proposed: number;
    approved: number | null;
    shortageLines: number;
    proposedFillRate: number;
    approvedFillRate: number | null;
  }[];
}

export type PlanStatus = 'draft' | 'approved' | 'converted' | 'cancelled';
export interface AllocationPlan extends Std {
  planNo: string;
  planType: 'new_store' | 'new_drop';
  locationId: string;
  sourceLocationId: string;
  seasonId: string | null;
  dropReleaseId: string | null;
  demandBasisNote: string | null;
  status: PlanStatus;
  approvedBy: string | null;
  approvedAt: string | null;
  transferId: string | null;
  lineCount?: number;
  totalQty?: number;
}
export interface AllocationPlanDetail extends AllocationPlan {
  totalQty: number;
  lines: {
    id: string;
    skuId: string;
    qty: number;
    skuCode?: string;
    styleCode?: string;
    colourCode?: string;
    sizeCode?: string;
  }[];
  allowedActions: ('approve' | 'convert' | 'cancel')[];
}

type Body = Record<string, unknown>;

export function rplApi(api: ApiClient) {
  const base = '/admin/rpl';
  return {
    norms: (q: Query = {}) => api.get<StockNorm[]>(`${base}/stock-norms`, { query: q }),
    upsertNorms: (b: Body) =>
      api.request<{ written: number; locations: number; skus: number }>('PUT', `${base}/stock-norms`, {
        body: b,
      }),
    copyNorms: (b: Body) => api.post<{ written: number }>(`${base}/stock-norms/copy`, b),
    deleteNorm: (id: string) => api.delete<{ deleted: boolean }>(`${base}/stock-norms/${id}`),
    runs: (q: Query = {}) => api.get<ReplenishmentRun[]>(`${base}/replenishment-runs`, { query: q }),
    run: (id: string, q: Query = {}) =>
      api.get<ReplenishmentRunDetail>(`${base}/replenishment-runs/${id}`, { query: q }),
    runSummary: (id: string) => api.get<RunSummary>(`${base}/replenishment-runs/${id}/summary`),
    startRun: (b: Body) => api.post<ReplenishmentRunDetail>(`${base}/replenishment-runs`, b),
    editRunLines: (id: string, lines: { lineId: string; approvedQty: number }[]) =>
      api.patch<ReplenishmentRunDetail>(`${base}/replenishment-runs/${id}/lines`, { lines }),
    approveRun: (id: string) => api.post<ReplenishmentRunDetail>(`${base}/replenishment-runs/${id}/approve`),
    discardRun: (id: string, note?: string) =>
      api.post<ReplenishmentRunDetail>(`${base}/replenishment-runs/${id}/discard`, note ? { note } : {}),
    plans: (q: Query = {}) => api.get<AllocationPlan[]>(`${base}/allocation-plans`, { query: q }),
    plan: (id: string) => api.get<AllocationPlanDetail>(`${base}/allocation-plans/${id}`),
    approvePlan: (id: string) => api.post<AllocationPlanDetail>(`${base}/allocation-plans/${id}/approve`),
    cancelPlan: (id: string) => api.post<AllocationPlanDetail>(`${base}/allocation-plans/${id}/cancel`),
  };
}

export function useRplApi() {
  const client = useApiClient();
  return useMemo(() => rplApi(client), [client]);
}
