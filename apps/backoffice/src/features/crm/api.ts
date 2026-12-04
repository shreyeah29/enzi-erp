import { useMemo } from 'react';
import { useApiClient } from '../../api/ApiProvider.js';
import type { ApiClient, Query } from '../../api/client.js';

/** Response shapes of apps/api/src/modules/crm. Customer PII arrives masked unless the caller holds view_pii. */

interface Std {
  id: string;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

export interface Customer {
  id: string;
  customerNo: string;
  phone: string | null;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  birthDate: string | null;
  preferredChannel: string | null;
  createdChannel: string;
  createdLocationId: string | null;
  status: 'active' | 'merged' | 'anonymised';
  mergedIntoId: string | null;
  anonymisedAt: string | null;
  createdAt: string;
  rowVersion: number;
  /** false when the API returned clear values (caller holds crm.customer.view_pii; the read is audited). */
  piiMasked: boolean;
}
export interface CustomerDetail extends Customer {
  addresses: {
    id: string;
    type: string;
    line1: string | null;
    line2: string | null;
    line3: string | null;
    city: string | null;
    postalCode: string | null;
    stateCode: string | null;
    countryCode: string;
    isDefault: boolean;
  }[];
  consents: { channel: string; purpose: string; granted: boolean; capturedAt: string; source?: string }[];
}

export interface MemberSummary {
  customer: Customer;
  membership: {
    id: string;
    memberNo: string;
    tierCode: string;
    tierName: string;
    isFoundingMember: boolean;
    foundingSeq: number | null;
    joinChannel: string;
    joinedAt: string;
    status: string;
  } | null;
  points: {
    points: number;
    lotPoints: number;
    debt: number;
    redeemValuePerPoint: string;
    expiringSoon: { expiresAt: string; points: number }[];
  } | null;
  offers: { code: string; offerType: string; validFrom: string; validTo: string }[];
}

export type MembershipStatus = 'active' | 'suspended' | 'closed';
export interface Membership extends Std {
  customerId: string;
  memberNo: string;
  tierId: string;
  joinedAt: string;
  joinChannel: 'store' | 'online';
  joinLocationId: string | null;
  isFoundingMember: boolean;
  foundingSeq: number | null;
  pointsDebt: number;
  status: MembershipStatus;
  tierCode: string;
  customerNo?: string;
}
export interface PointsLot extends Std {
  origin: string;
  earnedAt: string;
  expiresAt: string;
  pointsEarned: number;
  pointsRemaining: number;
}
export interface MembershipDetail extends Membership {
  balance: { points: number; lotPoints: number; debt: number };
  lots: PointsLot[];
  allowedActions: ('suspend' | 'reactivate' | 'close')[];
}
export interface LedgerEntry extends Std {
  membershipId: string;
  entryType: string;
  points: number;
  sourceType: string | null;
  sourceId: string | null;
  baseAmount: string | null;
  note: string | null;
}
export interface Tier extends Std {
  code: string;
  name: string;
}

export interface Adjustment extends Std {
  membershipId: string;
  points: number;
  reasonNote: string;
  status: 'requested' | 'approved' | 'rejected';
  approvalRequestId: string | null;
  decidedAt: string | null;
}

export type DeletionStatus = 'received' | 'verified' | 'completed' | 'rejected';
export interface DeletionRequest extends Std {
  customerId: string;
  customerNo?: string;
  requestedAt: string;
  requestChannel: string;
  verificationMethod: string | null;
  verifiedAt: string | null;
  status: DeletionStatus;
  completedAt: string | null;
  rejectedReason: string | null;
  retainedFieldsNote: string | null;
  note: string | null;
  allowedActions?: ('verify' | 'execute' | 'reject')[];
}

type Body = Record<string, unknown>;

export function crmApi(api: ApiClient) {
  return {
    customers: (q: Query = {}) => api.get<Customer[]>('/admin/crm/customers', { query: q }),
    customer: (id: string) => api.get<CustomerDetail>(`/admin/crm/customers/${id}`),
    summary: (id: string) => api.get<MemberSummary>(`/admin/crm/customers/${id}/summary`),
    memberships: (q: Query = {}) => api.get<Membership[]>('/admin/crm/memberships', { query: q }),
    membership: (id: string) => api.get<MembershipDetail>(`/admin/crm/memberships/${id}`),
    ledger: (id: string) => api.get<LedgerEntry[]>(`/admin/crm/memberships/${id}/ledger`),
    patchMembership: (id: string, b: Body, rowVersion: number) =>
      api.patch<Membership>(`/admin/crm/memberships/${id}`, b, { ifMatch: rowVersion }),
    tiers: () => api.get<Tier[]>('/admin/crm/tiers'),
    adjust: (b: Body) => api.post<Adjustment>('/admin/crm/points/adjust', b),
    adjustments: (status?: string) =>
      api.get<Adjustment[]>('/admin/crm/points/adjustments', { query: { status } }),
    deletions: (q: Query = {}) => api.get<DeletionRequest[]>('/admin/crm/deletion-requests', { query: q }),
    deletion: (id: string) => api.get<DeletionRequest>(`/admin/crm/deletion-requests/${id}`),
    createDeletion: (b: Body) => api.post<DeletionRequest>('/admin/crm/deletion-requests', b),
    sendDeletionOtp: (id: string) =>
      api.post<{ challengeId: string; expiresAt: string }>(`/admin/crm/deletion-requests/${id}/otp`),
    verifyDeletion: (id: string, b: Body) =>
      api.post<DeletionRequest>(`/admin/crm/deletion-requests/${id}/verify`, b),
    executeDeletion: (id: string) => api.post<DeletionRequest>(`/admin/crm/deletion-requests/${id}/execute`),
    rejectDeletion: (id: string, reason: string) =>
      api.post<DeletionRequest>(`/admin/crm/deletion-requests/${id}/reject`, { reason }),
  };
}

export function useCrmApi() {
  const client = useApiClient();
  return useMemo(() => crmApi(client), [client]);
}

/** Client-side masks matching the API's (§13.1): used to keep clear values hidden until "Reveal". */
export function maskPhone(p: string | null | undefined): string | null {
  if (!p) return p ?? null;
  const s = p.replace(/\s+/g, '');
  return s.length <= 6 ? '•'.repeat(s.length) : `${s.slice(0, 3)}${'•'.repeat(s.length - 6)}${s.slice(-3)}`;
}
export function maskEmail(e: string | null | undefined): string | null {
  if (!e) return e ?? null;
  const [u, d] = e.split('@');
  return `${(u ?? '').slice(0, 1)}•••@${d ?? ''}`;
}
export function maskName(n: string | null | undefined): string | null {
  if (!n) return n ?? null;
  return `${n.slice(0, 1)}•••`;
}
