import { useMemo } from 'react';
import { useApiClient } from '../../api/ApiProvider.js';
import type { ApiClient, Query } from '../../api/client.js';
import type { Customer } from '../crm/api.js';

/** Response shapes of apps/api/src/modules/cs. */

export type CaseStatus = 'open' | 'in_progress' | 'resolved' | 'closed';
export type CasePriority = 'low' | 'medium' | 'high' | 'urgent';
export type CaseType = 'delivery_complaint' | 'negative_review' | 'order_query' | 'return_query' | 'other';
export type CaseAction = 'start' | 'resolve' | 'close' | 'reopen';

export interface CsCase {
  id: string;
  caseNo: string;
  customerId: string | null;
  caseType: CaseType;
  categoryId: string | null;
  source: string;
  subject: string;
  description: string | null;
  relatedType: string | null;
  relatedId: string | null;
  legalEntityId: string | null;
  locationId: string | null;
  rating: number | null;
  reviewSource: string | null;
  priority: CasePriority;
  assignedTo: string | null;
  firstResponseDueAt: string | null;
  firstResponseAt: string | null;
  slaDueAt: string;
  slaBreachedAt: string | null;
  exceptionId: string | null;
  status: CaseStatus;
  resolutionNote: string | null;
  resolvedAt: string | null;
  createdAt: string;
  rowVersion: number;
  categoryCode?: string | null;
  assigneeName?: string | null;
  overdue?: boolean;
}

export interface CaseNote {
  id: string;
  caseId: string;
  kind: 'internal' | 'inbound' | 'outbound' | 'system';
  channel: 'phone' | 'email' | 'whatsapp' | 'sms' | null;
  note: string;
  isCustomerVisible: boolean;
  messageId: string | null;
  authorId: string | null;
  authorName: string | null;
  messageStatus: string | null;
  createdAt: string;
}

export interface CaseDetail extends CsCase {
  categoryName: string | null;
  /** Always masked (CS never receives clear PII). */
  customer: Customer | null;
  notes: CaseNote[];
  attachments: unknown[];
  allowedActions: CaseAction[];
}

export interface CaseCategory {
  id: string;
  code: string;
  name: string;
  caseType: CaseType;
  defaultPriority: CasePriority;
  active: boolean;
}

type Body = Record<string, unknown>;

export function csApi(api: ApiClient) {
  return {
    cases: (q: Query = {}) => api.get<CsCase[]>('/admin/cs/cases', { query: q }),
    case: (id: string) => api.get<CaseDetail>(`/admin/cs/cases/${id}`),
    create: (b: Body) => api.post<CsCase>('/admin/cs/cases', b),
    assign: (id: string, b: Body) => api.post<CaseDetail>(`/admin/cs/cases/${id}/assign`, b),
    note: (id: string, b: Body) => api.post<unknown>(`/admin/cs/cases/${id}/notes`, b),
    reply: (id: string, b: Body) => api.post<unknown>(`/admin/cs/cases/${id}/replies`, b),
    resolve: (id: string, resolutionNote: string) =>
      api.post<unknown>(`/admin/cs/cases/${id}/resolve`, { resolutionNote }),
    close: (id: string, resolutionNote?: string) =>
      api.post<unknown>(`/admin/cs/cases/${id}/close`, resolutionNote ? { resolutionNote } : {}),
    reopen: (id: string, note: string) => api.post<unknown>(`/admin/cs/cases/${id}/reopen`, { note }),
    categories: () => api.get<CaseCategory[]>('/admin/cs/categories'),
  };
}

export function useCsApi() {
  const client = useApiClient();
  return useMemo(() => csApi(client), [client]);
}
