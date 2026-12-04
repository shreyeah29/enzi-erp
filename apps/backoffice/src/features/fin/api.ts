import { useMemo } from 'react';
import { useApiClient } from '../../api/ApiProvider.js';
import type { ApiClient, Query } from '../../api/client.js';
import type { FiscalPeriod } from '../../api/types.js';

/**
 * FIN response shapes (apps/api/src/modules/fin). Field names are the camelCase SQL columns of fin.* tables
 * (db/migrations/0010_fin_ledger.sql) plus the columns each query joins. Amounts are decimal strings.
 */
interface Std {
  id: string;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense';
export interface Account extends Std {
  legalEntityId: string;
  code: string;
  name: string;
  accountType: AccountType;
  isControl: boolean;
  currency: string | null;
  systemRole: string | null;
  status: 'active' | 'inactive';
}

export interface BankAccount extends Std {
  legalEntityId: string;
  code: string;
  bankName: string;
  accountNoMasked: string;
  currency: string;
  glAccountId: string;
  paymentFileFormat: string;
  status: 'active' | 'inactive';
}

export type JournalStatus = 'pending_approval' | 'posted' | 'reversed' | 'rejected';
export interface Journal extends Std {
  journalNo: string;
  legalEntityId: string;
  journalDate: string;
  kind: 'auto' | 'manual' | 'reversal' | 'revaluation';
  eventType: string | null;
  sourceType: string | null;
  sourceId: string | null;
  currency: string;
  status: JournalStatus;
  reversalOfId: string | null;
  approvalRequestId: string | null;
  narration: string | null;
  postedAt: string | null;
  /** Sum of debits (list only). */
  total?: string | null;
}
export interface JournalLine extends Std {
  journalId: string;
  lineNo: number;
  accountId: string;
  lineRole: string | null;
  debit: string;
  credit: string;
  txnCurrency: string;
  txnAmount: string;
  fxRate: string;
  locationId: string | null;
  channel: string | null;
  costCentre: string | null;
  memo: string | null;
  accountCode: string;
  accountName: string;
}
export interface JournalDetail extends Journal {
  lines: JournalLine[];
}

export type InvoiceStatus = 'draft' | 'approved' | 'partially_paid' | 'paid' | 'cancelled';
export interface SupplierInvoice extends Std {
  legalEntityId: string;
  supplierId: string;
  supplierInvoiceNo: string;
  invoiceType: 'fg' | 'material' | 'freight' | 'customs_broker' | 'carrier' | 'other';
  invoiceDate: string;
  dueDate: string;
  currency: string;
  amountNet: string;
  amountTax: string;
  amountTotal: string;
  amountPaid: string;
  amountCredited: string;
  amountWrittenOff: string;
  amountOpen: string;
  fxRate: string | null;
  amountFunctional: string | null;
  matchStatus: 'unmatched' | 'matched' | 'variance';
  hold: boolean;
  holdReason: string | null;
  status: InvoiceStatus;
  journalId: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  notes: string | null;
  createdBy?: string | null;
  /** List only (joined from the supplier directory). */
  supplierName?: string;
}
export interface SupplierInvoiceLine extends Std {
  invoiceId: string;
  lineNo: number;
  poLineId: string | null;
  receiptId: string | null;
  description: string;
  qty: string;
  unitPrice: string;
  amount: string;
  expectedUnitPrice: string | null;
  receivedQty: string | null;
  matchStatus: 'unmatched' | 'matched' | 'variance';
}
export interface SupplierInvoiceDetail extends SupplierInvoice {
  lines: SupplierInvoiceLine[];
}

export type RunStatus = 'draft' | 'pending_approval' | 'approved' | 'exported' | 'confirmed' | 'cancelled';
export interface PaymentRun extends Std {
  runNo: string;
  legalEntityId: string;
  bankAccountId: string;
  runDate: string;
  dueBy: string;
  totalFunctional: string;
  approvalRequestId: string | null;
  exportFileId: string | null;
  status: RunStatus;
  preparedBy: string | null;
}
export interface PaymentRunLine extends Std {
  runId: string;
  supplierInvoiceId: string;
  supplierId: string;
  currency: string;
  amountTxn: string;
  bankSnapshot: Record<string, unknown> | null;
  status: 'included' | 'held' | 'paid' | 'rejected';
  holdReason: string | null;
  supplierInvoiceNo: string;
  dueDate: string;
  paidOn: string | null;
  bankReference: string | null;
  fxRateOnPaymentDate: string | null;
  amountFunctional: string | null;
  realisedFxGainLoss: string | null;
  journalId: string | null;
}
export interface PaymentRunDetail extends PaymentRun {
  lines: PaymentRunLine[];
}
export interface BankFileExport extends PaymentRun {
  file: { id: string; url: string };
  lines: number;
}

export interface IcInvoice extends Std {
  icInvoiceNo: string;
  sellerEntityId: string;
  buyerEntityId: string;
  shipmentId: string;
  invoiceDate: string;
  currency: string;
  transferPriceMethod: 'cost_plus';
  markupPct: string;
  total: string;
  sellerFxRate: string;
  buyerFxRate: string;
  amountSettled: string;
  sellerJournalId: string | null;
  buyerJournalId: string | null;
  status: 'posted' | 'settled';
}
export interface IcInvoiceLine extends Std {
  icInvoiceId: string;
  lineNo: number;
  skuId: string;
  qty: string;
  unitCost: string;
  unitPrice: string;
  amount: string;
}
export interface IcInvoiceDetail extends IcInvoice {
  lines: IcInvoiceLine[];
}

export interface TrialBalance {
  legalEntityId: string;
  currency: string;
  from: string | null;
  asOf: string;
  lines: {
    accountId: string;
    code: string;
    name: string;
    accountType: AccountType;
    debit: string;
    credit: string;
    balanceDebit: string;
    balanceCredit: string;
  }[];
  totalDebit: string;
  totalCredit: string;
  balanced: boolean;
}

export const AGEING_BUCKETS = ['current', 'd1_30', 'd31_60', 'd61_90', 'd90_plus'] as const;
export type AgeingBucket = (typeof AGEING_BUCKETS)[number];
export interface ApAgeing {
  legalEntityId: string;
  currency: string;
  asOf: string;
  totals: Record<AgeingBucket, string>;
  total: string;
  suppliers: { partyId: string; partyName: string; buckets: Record<AgeingBucket, string> }[];
  lines: {
    kind: 'supplier_invoice' | 'intercompany';
    id: string;
    docNo: string;
    partyId: string;
    partyName: string;
    docDate: string;
    dueDate: string;
    daysPastDue: number;
    bucket: AgeingBucket;
    currency: string;
    openTxn: string;
    openFunctional: string;
  }[];
}

export interface CloseCheck {
  code: string;
  label: string;
  status: 'pass' | 'fail' | 'skipped';
  blocking: boolean;
  detail?: unknown;
}
export interface CloseChecklist {
  period: FiscalPeriod;
  ready: boolean;
  checks: CloseCheck[];
}

type Body = Record<string, unknown>;

/** FIN endpoints (base /api/v1/admin, spec §8.2 FIN rows). */
export function finApi(api: ApiClient) {
  return {
    accounts: (legalEntityId: string) => api.get<Account[]>('/admin/accounts', { query: { legalEntityId } }),
    createAccount: (b: Body) => api.post<Account>('/admin/accounts', b),
    seedAccounts: (legalEntityId: string) => api.post<unknown>('/admin/accounts/seed', { legalEntityId }),
    bankAccounts: (legalEntityId: string) =>
      api.get<BankAccount[]>('/admin/bank-accounts', { query: { legalEntityId } }),

    journals: (q: Query) => api.get<Journal[]>('/admin/journals', { query: q }),
    journal: (id: string) => api.get<JournalDetail>(`/admin/journals/${id}`),
    createManualJournal: (b: Body) =>
      api.post<JournalDetail & { approvalRequestId: string }>('/admin/journals', b),
    reverseJournal: (id: string, b: { reason: string; reversalDate?: string }) =>
      api.post<{ reversedId: string; reversal: JournalDetail }>(`/admin/journals/${id}/reverse`, b),

    invoices: (q: Query) => api.get<SupplierInvoice[]>('/admin/supplier-invoices', { query: q }),
    invoice: (id: string) => api.get<SupplierInvoiceDetail>(`/admin/supplier-invoices/${id}`),
    createInvoice: (b: Record<string, unknown>) =>
      api.post<SupplierInvoiceDetail>('/admin/supplier-invoices', b),
    approveInvoice: (id: string) => api.post<SupplierInvoice>(`/admin/supplier-invoices/${id}/approve`),
    holdInvoice: (id: string, b: { hold: boolean; reason?: string }) =>
      api.post<SupplierInvoice>(`/admin/supplier-invoices/${id}/hold`, b),
    cancelInvoice: (id: string, reason: string) =>
      api.post<SupplierInvoice>(`/admin/supplier-invoices/${id}/cancel`, { reason }),

    paymentRuns: (q: Query) => api.get<PaymentRun[]>('/admin/payment-runs', { query: q }),
    paymentRun: (id: string) => api.get<PaymentRunDetail>(`/admin/payment-runs/${id}`),
    createPaymentRun: (b: Body) =>
      api.post<PaymentRunDetail & { skipped: unknown[] }>('/admin/payment-runs', b),
    submitRun: (id: string) => api.post<PaymentRun>(`/admin/payment-runs/${id}/submit`),
    decideRun: (id: string, decision: 'approve' | 'reject', comment?: string) =>
      api.post<PaymentRunDetail>(`/admin/payment-runs/${id}/${decision}`, comment ? { comment } : {}),
    exportBankFile: (id: string) => api.post<BankFileExport>(`/admin/payment-runs/${id}/export-bank-file`),
    confirmRun: (id: string, b: { paidOn: string; bankReference: string; rejectedLineIds?: string[] }) =>
      api.post<PaymentRunDetail & { realisedFxGainLoss: string }>(`/admin/payment-runs/${id}/confirm`, b),
    cancelRun: (id: string) => api.post<PaymentRun>(`/admin/payment-runs/${id}/cancel`),

    icInvoices: (legalEntityId?: string) =>
      api.get<IcInvoice[]>('/admin/intercompany-invoices', { query: { legalEntityId } }),
    icInvoice: (id: string) => api.get<IcInvoiceDetail>(`/admin/intercompany-invoices/${id}`),

    closeChecklist: (periodId: string, legalEntityId: string) =>
      api.get<CloseChecklist>(`/admin/fiscal-periods/${periodId}/close-checklist`, {
        query: { legalEntityId },
      }),
    softClose: (periodId: string, legalEntityId: string) =>
      api.post<FiscalPeriod>(`/admin/fiscal-periods/${periodId}/soft-close`, { legalEntityId }),
    closePeriod: (periodId: string, legalEntityId: string) =>
      api.post<FiscalPeriod>(`/admin/fiscal-periods/${periodId}/close`, { legalEntityId }),

    trialBalance: (q: { legalEntityId: string; asOf: string; from?: string }) =>
      api.get<TrialBalance>('/admin/reports/trial-balance', { query: q }),
    apAgeing: (q: { legalEntityId: string; asOf: string }) =>
      api.get<ApAgeing>('/admin/reports/ap-ageing', { query: q }),
  };
}

export type FinApi = ReturnType<typeof finApi>;

export function useFinApi(): FinApi {
  const client = useApiClient();
  return useMemo(() => finApi(client), [client]);
}
