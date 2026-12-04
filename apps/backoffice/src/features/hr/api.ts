import { useMemo } from 'react';
import { useApiClient } from '../../api/ApiProvider.js';
import type { ApiClient, Query } from '../../api/client.js';

/** Response shapes of apps/api/src/modules/hr (camelCase rows plus joined columns). */

interface Std {
  id: string;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

export type EmployeeStatus = 'active' | 'inactive' | 'exited';
export interface Employee extends Std {
  employeeNo: string;
  legalEntityId: string;
  userId: string | null;
  fullName: string;
  /** Masked in lists (§13.1). */
  personalPhone: string | null;
  personalEmail: string | null;
  employmentType: 'full_time' | 'contract' | 'per_visit_inspector';
  jobTitle: string | null;
  department: string | null;
  locationId: string | null;
  countryCode: string;
  managerEmployeeId: string | null;
  startDate: string;
  endDate: string | null;
  status: EmployeeStatus;
  managerName?: string | null;
  managerNo?: string | null;
}
export interface EmployeeDetail extends Employee {
  manager: { id: string; employeeNo: string; fullName: string } | null;
}
export interface Compensation {
  id: string;
  employeeId: string;
  payBasis: 'monthly' | 'per_visit' | 'daily';
  amount: string;
  currency: string;
  effectiveFrom: string;
  note: string | null;
}
export interface EmployeeBank {
  id: string;
  employeeId: string;
  bankName: string;
  accountNo: string;
  ifscSwift: string;
  updatedAt: string;
}

export type TripStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'cancelled' | 'closed';
export interface Trip extends Std {
  tripNo: string;
  employeeId: string;
  purpose: string;
  destinationCountry: string;
  destinationCity: string;
  startDate: string;
  endDate: string;
  allowanceAmount: string;
  currency: string;
  status: TripStatus;
  approvalRequestId: string | null;
  approvedAt: string | null;
  employeeNo?: string;
  employeeName?: string;
}
export interface Topup extends Std {
  tripId: string;
  amount: string;
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  approvalRequestId: string | null;
  decidedAt: string | null;
}
export interface TripDetail extends Trip {
  employee: { id: string; employeeNo: string; fullName: string };
  approvedTopups: string;
  cap: string;
  topups: Topup[];
  claimed: { currency: string; total: string; claims: number }[];
  allowedActions: string[];
}

export type ClaimStatus =
  'draft' | 'submitted' | 'manager_approved' | 'rejected' | 'included_in_payroll' | 'paid';
export interface Claim extends Std {
  claimNo: string;
  employeeId: string;
  tripId: string | null;
  claimDate: string;
  baseCurrency: string;
  totalBase: string;
  overAllowanceBase: string;
  description: string | null;
  status: ClaimStatus;
  approvalRequestId: string | null;
  submittedAt: string | null;
  approvedAt: string | null;
  employeeNo?: string;
  employeeName?: string;
}
export interface ClaimLine extends Std {
  claimId: string;
  category: 'travel' | 'hotel' | 'meals' | 'local_conveyance';
  spendDate: string;
  description: string | null;
  amount: string;
  currency: string;
  fxRateClaimDate: string;
  amountBase: string;
  receiptFileId: string | null;
}
export interface ClaimDetail extends Claim {
  employee: { id: string; employeeNo: string; fullName: string };
  lines: ClaimLine[];
  receipts: unknown[];
  allowedActions: string[];
}

export interface AttendanceDay extends Std {
  employeeId: string;
  workDate: string;
  firstIn: string | null;
  lastOut: string | null;
  workedMinutes: number;
  overtimeMinutes: number;
  status: 'present' | 'absent' | 'weekly_off' | 'holiday' | 'incomplete';
  shiftId: string | null;
  employeeNo: string;
  employeeName: string;
}

export type PayrollStatus = 'open' | 'inputs_locked' | 'exported' | 'results_imported' | 'posted';
export interface PayrollPeriod extends Std {
  legalEntityId: string;
  periodMonth: string;
  status: PayrollStatus;
  inputsLockedAt: string | null;
  exportedAt: string | null;
  exportFileId: string | null;
  resultsImportedAt: string | null;
}
export interface PayrollInput extends Std {
  periodId: string;
  employeeId: string;
  inputType: 'days_worked' | 'overtime_minutes' | 'reimbursement' | 'allowance' | 'per_visit_fee';
  amountOrQty: string;
  currency: string | null;
  sourceType: string | null;
  sourceId: string | null;
  employeeNo: string;
  employeeName: string;
}
export interface PayrollPeriodDetail extends PayrollPeriod {
  allowedActions: string[];
  inputs: PayrollInput[];
}
export interface PayrollResult {
  id: string;
  employeeId: string;
  employeeNo: string;
  fullName: string;
  gross: string;
  net: string;
  employerCost: string;
  currency: string;
  providerRef: string | null;
}

type Body = Record<string, unknown>;

export function hrApi(api: ApiClient) {
  return {
    employees: (q: Query = {}) => api.get<Employee[]>('/admin/employees', { query: q }),
    employee: (id: string) => api.get<EmployeeDetail>(`/admin/employees/${id}`),
    createEmployee: (b: Body) => api.post<Employee>('/admin/employees', b),
    updateEmployee: (id: string, b: Body, rowVersion: number) =>
      api.patch<Employee>(`/admin/employees/${id}`, b, { ifMatch: rowVersion }),
    compensation: (id: string) => api.get<Compensation[]>(`/admin/employees/${id}/compensation`),
    recordCompensation: (id: string, b: Body) =>
      api.post<Compensation>(`/admin/employees/${id}/compensation`, b),
    bank: (id: string) => api.get<EmployeeBank | null>(`/admin/employees/${id}/bank`),
    trips: (q: Query = {}) => api.get<Trip[]>('/admin/trips', { query: q }),
    trip: (id: string) => api.get<TripDetail>(`/admin/trips/${id}`),
    claims: (q: Query = {}) => api.get<Claim[]>('/admin/expense-claims', { query: q }),
    claim: (id: string) => api.get<ClaimDetail>(`/admin/expense-claims/${id}`),
    attendance: (q: Query) => api.get<AttendanceDay[]>('/admin/attendance', { query: q }),
    derive: (b: Body) => api.post<unknown>('/admin/attendance/derive', b),
    payrollPeriods: (q: Query = {}) => api.get<PayrollPeriod[]>('/admin/payroll-periods', { query: q }),
    payrollPeriod: (id: string) => api.get<PayrollPeriodDetail>(`/admin/payroll-periods/${id}`),
    createPayrollPeriod: (b: Body) => api.post<PayrollPeriod>('/admin/payroll-periods', b),
    payrollAction: (id: string, action: 'lock-inputs' | 'reopen') =>
      api.post<PayrollPeriod>(`/admin/payroll-periods/${id}/${action}`),
    exportPayroll: (id: string) =>
      api.post<PayrollPeriod & { employees: number; file: { id: string; url: string } }>(
        `/admin/payroll-periods/${id}/export`,
      ),
    payrollExportFile: (id: string) =>
      api.get<{ id: string; url: string }>(`/admin/payroll-periods/${id}/export`),
    payrollResults: (id: string) => api.get<PayrollResult[]>(`/admin/payroll-periods/${id}/results`),
  };
}

export function useHrApi() {
  const client = useApiClient();
  return useMemo(() => hrApi(client), [client]);
}
