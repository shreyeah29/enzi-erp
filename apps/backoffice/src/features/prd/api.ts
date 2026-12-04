import { useMemo } from 'react';
import { useApiClient } from '../../api/ApiProvider.js';
import type { ApiClient, Query } from '../../api/client.js';

/** Response shapes of apps/api/src/modules/prd (camelCase of prd.* rows plus joined columns). */

interface Std {
  id: string;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

export type OrderStatus = 'planned' | 'in_production' | 'ex_factory' | 'cancelled';
export type MilestoneStatus = 'pending' | 'in_progress' | 'done' | 'late';

export interface BoardMilestone {
  code: string;
  name: string;
  seq: number;
  status: MilestoneStatus;
  plannedDate: string | null;
  forecastDate: string | null;
  actualDate: string | null;
  qtyCompleted: number;
}

export interface ProductionOrder extends Std {
  poId: string;
  poNo: string;
  poType: string;
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  legalEntityId: string;
  currency: string;
  exFactoryDate: string | null;
  graceDays: number;
  forecastExFactoryDate: string | null;
  actualExFactoryDate: string | null;
  lastUpdateOn: string | null;
  status: OrderStatus;
  lateAfter: string | null;
  daysLate?: number | null;
  milestones?: BoardMilestone[] | null;
}

export interface OrderMilestone extends Std {
  poId: string;
  milestoneTemplateId: string;
  seq: number;
  code: string;
  name: string;
  plannedDate: string | null;
  forecastDate: string | null;
  actualDate: string | null;
  qtyCompleted: number;
  status: MilestoneStatus;
  isExFactory: boolean;
}

export interface ProgressUpdate extends Std {
  poId: string;
  milestoneTemplateId: string;
  milestoneCode: string;
  milestoneName: string;
  reportDate: string;
  qtyCompleted: number;
  remarks: string | null;
  source?: string;
  enteredByName?: string | null;
}

export type PenaltyStatus = 'not_applicable' | 'calculated' | 'confirmed' | 'waived' | 'posted';
export interface Delay extends Std {
  poId: string;
  poNo: string;
  supplierId: string;
  legalEntityId: string;
  detectedOn: string;
  lateAfter: string;
  forecastExFactoryDate: string | null;
  actualExFactoryDate: string | null;
  daysLate: number;
  reasonCodeId: string | null;
  reasonCode: string | null;
  reasonDescription: string | null;
  reasonNote: string | null;
  penaltyBasis: string | null;
  penaltyRatePct: string | null;
  penaltyCapPct: string | null;
  penaltyUnits: number | null;
  penaltyBasisAmount: string | null;
  penaltyAmount: string | null;
  penaltyCurrency: string | null;
  penaltyStatus: PenaltyStatus;
  penaltyWarning: string | null;
  penaltyDecisionNote: string | null;
  penaltyDecidedAt: string | null;
  status: 'open' | 'closed';
  closedAt: string | null;
}

export interface ProductionDetail extends ProductionOrder {
  milestones: OrderMilestone[];
  progressUpdates: ProgressUpdate[];
  openDelay: Delay | null;
}

type Body = Record<string, unknown>;

export function prdApi(api: ApiClient) {
  const base = '/admin/prd';
  return {
    board: (q: Query = {}) => api.get<ProductionOrder[]>(`${base}/orders`, { query: q }),
    order: (poId: string) => api.get<ProductionDetail>(`${base}/purchase-orders/${poId}`),
    addProgress: (poId: string, b: Body) =>
      api.post<unknown>(`${base}/purchase-orders/${poId}/progress-updates`, b),
    delays: (q: Query = {}) => api.get<Delay[]>(`${base}/delays`, { query: q }),
    delay: (id: string) => api.get<Delay>(`${base}/delays/${id}`),
    setReason: (id: string, b: { reasonCode: string; note?: string }) =>
      api.post<Delay>(`${base}/delays/${id}/reason`, b),
    confirmPenalty: (id: string, note?: string) =>
      api.post<Delay>(`${base}/delays/${id}/confirm-penalty`, note ? { note } : {}),
    waivePenalty: (id: string, note: string) => api.post<Delay>(`${base}/delays/${id}/waive`, { note }),
    closeDelay: (id: string) => api.post<Delay>(`${base}/delays/${id}/close`),
  };
}

export function usePrdApi() {
  const client = useApiClient();
  return useMemo(() => prdApi(client), [client]);
}
