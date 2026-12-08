import type { ApiClient, Query } from './client.js';
import type * as M from './module-types.js';
import {
  type AddPermissionResult,
  type ApprovalDetail,
  type ApprovalRequest,
  type AuditEntry,
  type Currency,
  type DeadLetter,
  type Device,
  type EnrolledDevice,
  type FiscalPeriod,
  type FxRate,
  type Job,
  type LegalEntity,
  type Location,
  MeSchema,
  MfaEnrolSchema,
  type NumberSeries,
  type PeriodStatus,
  type Permission,
  type ReasonCode,
  type Role,
  type TaxRegistration,
  TokenPairSchema,
  type Uom,
  type UomConversion,
  type User,
  type UserStatus,
} from './types.js';

/** One function per platform endpoint (apps/api/src/platform/**). Paths are relative to /api/v1. */
export function endpoints(api: ApiClient) {
  type Body = Record<string, unknown>;
  return {
    auth: {
      login: (b: { email: string; password: string; totp?: string }) =>
        api.post('/auth/login', b, { auth: false, schema: TokenPairSchema }),
      /** Revokes the refresh cookie's token and clears the cookie. */
      logout: () => api.post<void>('/auth/logout', undefined, { auth: false }),
      me: () => api.get('/auth/me', { schema: MeSchema }),
      mfaEnrol: () => api.post('/auth/mfa/enrol', undefined, { schema: MfaEnrolSchema }),
      mfaConfirm: (code: string) => api.post('/auth/mfa/confirm', { code }, { schema: TokenPairSchema }),
    },
    approvals: {
      inbox: () => api.get<ApprovalRequest[]>('/admin/approvals/inbox'),
      mine: () => api.get<ApprovalRequest[]>('/admin/approvals/mine'),
      get: (id: string) => api.get<ApprovalDetail>(`/admin/approvals/${id}`),
      decide: (id: string, decision: 'approve' | 'reject', comment?: string) =>
        api.post<{ id: string; status: string }>(`/admin/approvals/${id}/decision`, {
          decision,
          ...(comment ? { comment } : {}),
          channel: 'web',
        }),
      cancel: (id: string) => api.post<{ id: string; status: string }>(`/admin/approvals/${id}/cancel`),
    },
    org: {
      legalEntities: () => api.get<LegalEntity[]>('/admin/legal-entities'),
      createLegalEntity: (b: Body) => api.post<LegalEntity>('/admin/legal-entities', b),
      updateLegalEntity: (id: string, b: Body, rowVersion: number) =>
        api.patch<LegalEntity>(`/admin/legal-entities/${id}`, b, { ifMatch: rowVersion }),
      taxRegistrations: (legalEntityId?: string) =>
        api.get<TaxRegistration[]>('/admin/tax-registrations', { query: { legalEntityId } }),
      createTaxRegistration: (b: Body) => api.post<TaxRegistration>('/admin/tax-registrations', b),
      locations: (q: { type?: string; legalEntityId?: string } = {}) =>
        api.get<Location[]>('/admin/locations', { query: q }),
      createLocation: (b: Body) => api.post<Location>('/admin/locations', b),
      updateLocation: (id: string, b: Body, rowVersion: number) =>
        api.patch<Location>(`/admin/locations/${id}`, b, { ifMatch: rowVersion }),
      currencies: () => api.get<Currency[]>('/admin/currencies'),
      fxRates: (q: { from?: string; to?: string; dateFrom?: string } = {}) =>
        api.get<FxRate[]>('/admin/fx-rates', { query: q }),
      recordFxRate: (b: Body) => api.post<FxRate>('/admin/fx-rates', b),
      uoms: () => api.get<Uom[]>('/admin/uoms'),
      uomConversions: () => api.get<UomConversion[]>('/admin/uom-conversions'),
      upsertUomConversion: (b: Body) => api.post<UomConversion>('/admin/uom-conversions', b),
      reasonCodes: (domain?: string) => api.get<ReasonCode[]>('/admin/reason-codes', { query: { domain } }),
      createReasonCode: (b: Body) => api.post<ReasonCode>('/admin/reason-codes', b),
      numberSeries: (legalEntityId?: string) =>
        api.get<NumberSeries[]>('/admin/number-series', { query: { legalEntityId } }),
      createNumberSeries: (b: Body) => api.post<NumberSeries>('/admin/number-series', b),
      fiscalPeriods: (legalEntityId: string) =>
        api.get<FiscalPeriod[]>('/admin/fiscal-periods', { query: { legalEntityId } }),
      createFiscalYear: (b: Body) => api.post<FiscalPeriod[]>('/admin/fiscal-years', b),
      setPeriodStatus: (id: string, status: PeriodStatus, rowVersion: number) =>
        api.post<FiscalPeriod>(`/admin/fiscal-periods/${id}/status`, { status }, { ifMatch: rowVersion }),
    },
    access: {
      users: () => api.get<User[]>('/admin/users'),
      createUser: (b: Body) => api.post<User>('/admin/users', b),
      setUserStatus: (id: string, status: UserStatus) =>
        api.post<User>(`/admin/users/${id}/status`, { status }),
      resetPassword: (id: string, password: string) =>
        api.post<{ id: string }>(`/admin/users/${id}/password`, { password }),
      assignRole: (id: string, b: Body) => api.post<unknown>(`/admin/users/${id}/roles`, b),
      removeAssignment: (id: string, assignmentId: string) =>
        api.delete<{ id: string }>(`/admin/users/${id}/roles/${assignmentId}`),
      roles: () => api.get<Role[]>('/admin/roles'),
      createRole: (b: Body) => api.post<Role>('/admin/roles', b),
      addRolePermission: (roleId: string, permission: string) =>
        api.post<AddPermissionResult>(`/admin/roles/${roleId}/permissions`, { permission }),
      permissions: () => api.get<Permission[]>('/admin/permissions'),
      devices: (locationId?: string) => api.get<Device[]>('/admin/devices', { query: { locationId } }),
      enrolDevice: (b: Body) => api.post<EnrolledDevice>('/admin/devices', b),
      revokeDevice: (id: string) => api.post<{ id: string; status: string }>(`/admin/devices/${id}/revoke`),
    },
    audit: {
      search: (q: Record<string, string | number | undefined>) =>
        api.get<AuditEntry[]>('/admin/audit-log', { query: q }),
    },
    pim: {
      seasons: () => api.get<M.Season[]>('/admin/pim/seasons'),
      categories: () => api.get<M.Category[]>('/admin/pim/categories'),
      sizeScales: () => api.get<M.SizeScale[]>('/admin/pim/size-scales'),
      colours: () => api.get<M.Colour[]>('/admin/pim/colours'),
      styles: (q: Query = {}) => api.get<M.StyleListItem[]>('/admin/pim/styles', { query: q }),
      style: (id: string) => api.get<M.StyleDetail>(`/admin/pim/styles/${id}`),
      /** SKU by barcode (PIM `GET /admin/pim/barcodes/{value}`): sku code, style, colour, size. */
      skuByBarcode: (value: string) => api.get<M.SkuInfo>(`/admin/pim/barcodes/${encodeURIComponent(value)}`),
      createStyle: (b: Body) => api.post<M.StyleListItem>('/admin/pim/styles', b),
      addStyleColour: (id: string, b: Body) => api.post<unknown>(`/admin/pim/styles/${id}/colours`, b),
      styleAction: (id: string, action: M.StyleAction) =>
        api.post<M.StyleListItem>(`/admin/pim/styles/${id}/actions/${action}`),
      completeness: (id: string) => api.get<{ missing: string[] }>(`/admin/pim/styles/${id}/completeness`),
      materials: (q: Query = {}) => api.get<M.Material[]>('/admin/pim/materials', { query: q }),
      material: (id: string) => api.get<M.MaterialDetail>(`/admin/pim/materials/${id}`),
      createMaterial: (b: Body) => api.post<M.Material>('/admin/pim/materials', b),
      updateMaterial: (id: string, b: Body, rowVersion: number) =>
        api.patch<M.Material>(`/admin/pim/materials/${id}`, b, { ifMatch: rowVersion }),
      priceLists: () => api.get<M.PriceList[]>('/admin/pim/price-lists'),
      priceChanges: (status?: string) =>
        api.get<M.PriceChange[]>('/admin/pim/price-changes', { query: { status } }),
      priceChange: (id: string) => api.get<M.PriceChangeDetail>(`/admin/pim/price-changes/${id}`),
      proposePriceChange: (b: Body) =>
        api.post<M.PriceChange & { approvalRequestId: string }>('/admin/pim/price-changes', b),
    },
    ctl: {
      exceptions: (q: Query = {}) => api.get<M.ExceptionItem[]>('/admin/ctl/exceptions', { query: q }),
      exception: (id: string) => api.get<M.ExceptionDetail>(`/admin/ctl/exceptions/${id}`),
      acknowledge: (id: string) => api.post<unknown>(`/admin/ctl/exceptions/${id}/acknowledge`),
      comment: (id: string, note: string) =>
        api.post<unknown>(`/admin/ctl/exceptions/${id}/comments`, { note }),
      reassign: (id: string, b: Body) => api.post<unknown>(`/admin/ctl/exceptions/${id}/reassign`, b),
      resolve: (id: string, b: { reasonCode: string; note: string }) =>
        api.post<unknown>(`/admin/ctl/exceptions/${id}/resolve`, b),
      close: (id: string) => api.post<unknown>(`/admin/ctl/exceptions/${id}/close`),
      reopen: (id: string, note: string) => api.post<unknown>(`/admin/ctl/exceptions/${id}/reopen`, { note }),
    },
    src: {
      purchaseOrders: (q: Query = {}) =>
        api.get<M.PurchaseOrder[]>('/admin/src/purchase-orders', { query: q }),
      purchaseOrder: (id: string) => api.get<M.PurchaseOrderDetail>(`/admin/src/purchase-orders/${id}`),
      poAction: (id: string, action: 'submit' | 'issue') =>
        api.post<M.PurchaseOrderDetail>(`/admin/src/purchase-orders/${id}/${action}`),
      cancelPo: (id: string, b: { reasonCode: string; note?: string }) =>
        api.post<M.PurchaseOrderDetail>(`/admin/src/purchase-orders/${id}/cancel`, b),
      createPo: (b: Body) => api.post<M.PurchaseOrderDetail>('/admin/src/purchase-orders', b),
      addPoLines: (id: string, b: Body) =>
        api.post<M.PurchaseOrderDetail>(`/admin/src/purchase-orders/${id}/lines`, b),
      updatePoLine: (id: string, lineId: string, b: Body) =>
        api.patch<M.PurchaseOrderDetail>(`/admin/src/purchase-orders/${id}/lines/${lineId}`, b),
      deletePoLine: (id: string, lineId: string) =>
        api.delete<M.PurchaseOrderDetail>(`/admin/src/purchase-orders/${id}/lines/${lineId}`),
      paymentTerms: () => api.get<M.PaymentTerm[]>('/admin/src/payment-terms'),
      suppliers: (q: Query = {}) => api.get<M.Supplier[]>('/admin/src/suppliers', { query: q }),
      supplier: (id: string) => api.get<M.SupplierDetail>(`/admin/src/suppliers/${id}`),
      createSupplier: (b: Body) => api.post<M.Supplier>('/admin/src/suppliers', b),
      updateSupplier: (id: string, b: Body, rowVersion: number) =>
        api.patch<M.Supplier>(`/admin/src/suppliers/${id}`, b, { ifMatch: rowVersion }),
      addSupplierSite: (id: string, b: Body) =>
        api.post<M.SupplierSite>(`/admin/src/suppliers/${id}/sites`, b),
      addSupplierContact: (id: string, b: Body) =>
        api.post<M.SupplierContact>(`/admin/src/suppliers/${id}/contacts`, b),
      revealSupplierBank: (id: string) =>
        api.get<M.SupplierBankRevealed>(`/admin/src/suppliers/${id}/bank-account`, {
          query: { reveal: 'true' },
        }),
      requestBankChange: (id: string, b: Body) =>
        api.request<M.SupplierBankMasked>('PUT', `/admin/src/suppliers/${id}/bank-account`, { body: b }),
      verifyBankChange: (id: string, comment?: string) =>
        api.post<M.SupplierBank>(
          `/admin/src/suppliers/${id}/bank-account/verify`,
          comment ? { comment } : {},
        ),
      contracts: (q: Query = {}) => api.get<M.Contract[]>('/admin/src/contracts', { query: q }),
      contract: (id: string) => api.get<M.ContractDetail>(`/admin/src/contracts/${id}`),
      createContract: (b: Body) => api.post<M.Contract>('/admin/src/contracts', b),
      updateContract: (id: string, b: Body, rowVersion: number) =>
        api.patch<M.Contract>(`/admin/src/contracts/${id}`, b, { ifMatch: rowVersion }),
      contractAction: (id: string, action: 'activate' | 'terminate') =>
        api.post<M.Contract>(`/admin/src/contracts/${id}/${action}`),
    },
    dev: {
      techPacks: (q: Query = {}) => api.get<M.TechPack[]>('/admin/dev/tech-packs', { query: q }),
      techPack: (id: string) => api.get<M.TechPackDetail>(`/admin/dev/tech-packs/${id}`),
      releaseTechPack: (id: string) => api.post<unknown>(`/admin/dev/tech-packs/${id}/release`),
      samples: (q: Query = {}) => api.get<M.Sample[]>('/admin/dev/samples', { query: q }),
      sample: (id: string) => api.get<M.SampleDetail>(`/admin/dev/samples/${id}`),
      receiveSample: (id: string, receivedOn?: string) =>
        api.post<unknown>(`/admin/dev/samples/${id}/receive`, receivedOn ? { receivedOn } : {}),
      reviewSample: (id: string, b: { role: string; decision: string; comments?: string }) =>
        api.post<unknown>(`/admin/dev/samples/${id}/reviews`, b),
      commentSample: (id: string, body: string) =>
        api.post<unknown>(`/admin/dev/samples/${id}/comments`, { body }),
    },
    integration: {
      deadLetters: () => api.get<DeadLetter[]>('/admin/integration/dead-letters'),
      replay: (id: string) =>
        api.post<{ id: string; status: string }>(`/admin/integration/dead-letters/${id}/replay`),
      jobs: () => api.get<Job[]>('/admin/integration/jobs'),
      runJob: (code: string) => api.post<unknown>(`/admin/integration/jobs/${encodeURIComponent(code)}/run`),
    },
  };
}

export type Endpoints = ReturnType<typeof endpoints>;
