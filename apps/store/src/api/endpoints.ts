import type { ApiClient } from './client.js';
import {
  type BinCount,
  type CloseReason,
  type CompletedSale,
  type CompleteIn,
  type CountIn,
  type CountPlan,
  type CustomerIn,
  type EnrolIn,
  type AdjustmentLineIn,
  type AdjustmentRequest,
  type GroupEnquiry,
  type HeldSale,
  type IncomingTransfer,
  MeSchema,
  type MemberSummary,
  MfaEnrolSchema,
  type MyAttendance,
  type OtpChallenge,
  type PaymentIn,
  type PaymentResultIn,
  type PickList,
  type PickListDetail,
  type PinStaff,
  type PunchIn,
  type PutawayTask,
  type Receipt,
  type ReasonCode,
  type Register,
  type ReturnLineIn,
  type Sale,
  type Session,
  type SimilarItem,
  type StoreException,
  type StoreTransfer,
  TokenPairSchema,
  type WmsReceipt,
} from './types.js';

/**
 * One function per endpoint ENZI Store calls (paths relative to /api/v1, read from the API controllers:
 * modules/pos/pos.controller.ts, modules/crm/crm.controller.ts, modules/wms/wms.controller.ts,
 * modules/hr/hr.controller.ts). Every `/store/*` POST carries an Idempotency-Key: actions the user may retry pass
 * their own `key` (kept until the action succeeds); the client generates one for the rest.
 */
export function endpoints(api: ApiClient) {
  const post = <T>(path: string, body: unknown, key?: string) =>
    api.post<T>(path, body ?? {}, key ? { idempotencyKey: key } : {});
  const pos = (p: string) => `/store/pos${p}`;

  return {
    auth: {
      login: (b: { email: string; password: string; totp?: string }) =>
        api.post('/auth/login', b, { auth: false, schema: TokenPairSchema }),
      /** Revokes the refresh cookie's token and clears the cookie. */
      logout: () => api.post<void>('/auth/logout', undefined, { auth: false }),
      me: () => api.get('/auth/me', { schema: MeSchema }),
      mfaEnrol: () => api.post('/auth/mfa/enrol', undefined, { schema: MfaEnrolSchema }),
      mfaConfirm: (code: string) => api.post('/auth/mfa/confirm', { code }, { schema: TokenPairSchema }),
      /** Staff on this registered device who can sign in with a PIN (device token header). */
      pinStaff: () => api.get<PinStaff[]>('/auth/pin-login/staff', { auth: false }),
      pinLogin: (userId: string, pin: string) =>
        api.post('/auth/pin-login', { userId, pin }, { auth: false, schema: TokenPairSchema }),
      setPin: (currentPassword: string, pin: string) => api.post<void>('/auth/pin', { currentPassword, pin }),
    },
    /** Health ping for the connectivity banner (AC-28). Not authenticated; 503 when the API is degraded. */
    health: (signal?: AbortSignal) =>
      api.get<{ status: string }>('/health', { auth: false, ...(signal ? { signal } : {}) }),
    /** Reason codes by domain (platform org). Staff without org access get the seeded list instead. */
    reasonCodes: (domain: string) => api.get<ReasonCode[]>('/admin/reason-codes', { query: { domain } }),

    pos: {
      registers: () => api.get<Register[]>(pos('/registers')),
      // The API answers 200 with an empty body when no session is open (Nest sends `null` that way). React Query
      // rejects `undefined` as query data, so "no session" is normalised to null here.
      currentSession: async (registerId: string) =>
        (await api.get<Session | null>(pos(`/registers/${registerId}/sessions/current`))) ?? null,
      session: (id: string) => api.get<Session>(pos(`/sessions/${id}`)),
      openSession: (registerId: string, openingFloat: string, key?: string) =>
        post<Session>(pos(`/registers/${registerId}/sessions/open`), { openingFloat }, key),
      startClose: (id: string) => post<Session>(pos(`/sessions/${id}/start-close`), {}),
      submitCounts: (id: string, counts: CountIn[], key?: string) =>
        post<Session>(pos(`/sessions/${id}/counts`), { counts }, key),
      closeSession: (id: string, reasons: CloseReason[], key?: string) =>
        post<Session>(pos(`/sessions/${id}/close`), { reasons }, key),

      newCart: (sessionId: string) => post<Sale>(pos('/sales'), { sessionId }),
      sale: (id: string) => api.get<Sale>(pos(`/sales/${id}`)),
      addLine: (saleId: string, barcode: string, qty = 1) =>
        post<Sale>(pos(`/sales/${saleId}/lines`), { barcode, qty }),
      removeLine: (saleId: string, lineId: string) =>
        api.delete<Sale>(pos(`/sales/${saleId}/lines/${lineId}`)),
      setCustomer: (saleId: string, b: CustomerIn) => post<Sale>(pos(`/sales/${saleId}/customer`), b),
      addPayment: (saleId: string, b: PaymentIn, key?: string) =>
        post<Sale>(pos(`/sales/${saleId}/payments`), b, key),
      paymentResult: (saleId: string, paymentId: string, b: PaymentResultIn, key?: string) =>
        post<Sale>(pos(`/sales/${saleId}/payments/${paymentId}/result`), b, key),
      voidPayment: (saleId: string, paymentId: string, note?: string) =>
        post<Sale>(pos(`/sales/${saleId}/payments/${paymentId}/void`), note ? { note } : {}),
      /** Online only (AC-28). The caller keeps `key` and `body` for a retry so the API completes the sale once. */
      completeSale: (saleId: string, body: CompleteIn, key: string) =>
        post<CompletedSale>(pos(`/sales/${saleId}/complete`), body, key),
      /** Ask for a void; a Store Manager decides it (on the till with their PIN, or in the approvals inbox). */
      requestVoid: (saleId: string, reason: string) =>
        post<Sale & { approvalRequestId: string }>(pos(`/sales/${saleId}/void`), { reason }),
      decideVoid: (
        saleId: string,
        b: { managerUserId: string; pin: string; decision: 'approve' | 'reject'; comment?: string },
      ) => post<Sale & { approvalStatus: string }>(pos(`/sales/${saleId}/void/decision`), b),
      holdSale: (saleId: string, note?: string) =>
        post<Sale>(pos(`/sales/${saleId}/hold`), note ? { note } : {}),
      recallSale: (saleId: string) => post<Sale>(pos(`/sales/${saleId}/recall`), {}),
      heldSales: (sessionId: string) => api.get<HeldSale[]>(pos(`/sessions/${sessionId}/held-sales`)),
      receipt: (saleId: string) => api.get<Receipt>(pos(`/sales/${saleId}/receipt`)),
      reprint: (saleId: string) => post<Receipt>(pos(`/sales/${saleId}/reprint`), {}),
      sendReceipt: (saleId: string, channel: 'whatsapp' | 'email') =>
        post<unknown>(pos(`/sales/${saleId}/receipt/send`), { channel }),
      lookup: (q: { receipt?: string; invoice?: string; phone?: string; locationId?: string }) =>
        api.get<Sale[]>(pos('/sales/lookup'), { query: q }),

      newReturn: (b: { sessionId: string; originalSaleId: string; phone?: string }) =>
        post<Sale>(pos('/returns'), b),
      addReturnLine: (returnId: string, b: ReturnLineIn, key?: string) =>
        post<Sale>(pos(`/returns/${returnId}/lines`), b, key),
      completeReturn: (returnId: string, body: CompleteIn, key: string) =>
        post<CompletedSale>(pos(`/returns/${returnId}/complete`), body, key),

      groupEnquiry: (q: { sku?: string; barcode?: string }) =>
        api.get<GroupEnquiry>(pos('/stock/group-enquiry'), { query: q }),
      // The API answers { sku, suggestions }; the till only lists the suggestions.
      similarItems: async (sku: string, location?: string) =>
        (await api.get<{ suggestions: SimilarItem[] }>(pos('/similar-items'), { query: { sku, location } }))
          .suggestions,
    },

    crm: {
      memberSummary: (phone: string) =>
        api.get<MemberSummary>(`/store/members/${encodeURIComponent(phone)}/summary`),
      enrolOtp: (phone: string) => post<OtpChallenge>('/store/members/otp', { phone }),
      enrol: (b: EnrolIn, key?: string) => post<MemberSummary>('/store/members/enrol', b, key),
      redeemOtp: (phone: string) => post<OtpChallenge>('/store/members/points/redeem-otp', { phone }),
      verifyOtp: (challengeId: string, code: string) =>
        post<{ challengeId: string; verified: boolean }>('/store/members/otp/verify', { challengeId, code }),
    },

    rtn: {
      /** Store-credit balance (RTN, `GET /admin/rtn/store-credit/{customerId}`); absent until RTN is installed. */
      storeCredit: (customerId: string) =>
        api.get<{ customerId: string; balance: string; currency: string }>(
          `/admin/rtn/store-credit/${customerId}`,
        ),
    },

    wms: {
      putawayTasks: (locationId: string) =>
        api.get<PutawayTask[]>('/store/wms/putaway-tasks', { query: { locationId, status: 'open' } }),
      confirmPutaway: (
        id: string,
        b: { fromBinCode?: string; barcode: string; toBinCode: string; qty: string },
        key?: string,
      ) => post<PutawayTask & { toBinCode?: string }>(`/store/wms/putaway-tasks/${id}/confirm`, b, key),
      binMove: (
        b: { locationId: string; fromBinCode: string; toBinCode: string; barcode: string; qty: string },
        key?: string,
      ) => post<unknown>('/store/wms/bin-moves', b, key),
      pickLists: (locationId: string) =>
        api.get<PickList[]>('/store/wms/pick-lists', { query: { locationId, status: 'open,in_progress' } }),
      pickList: (id: string) => api.get<PickListDetail>(`/store/wms/pick-lists/${id}`),
      confirmPick: (
        id: string,
        taskId: string,
        b: { binCode: string; barcode: string; qty: number },
        key?: string,
      ) => post<unknown>(`/store/wms/pick-lists/${id}/tasks/${taskId}/confirm`, b, key),
      receipts: (locationId: string) =>
        api.get<WmsReceipt[]>('/store/wms/receipts', { query: { locationId } }),
      scanReceipt: (id: string, b: { barcode: string; qty: string; damaged: boolean }, key?: string) =>
        post<unknown>(`/store/wms/receipts/${id}/scan`, b, key),
      /** Count plans in progress at the location (INV owns them; listed through the INV view permission). */
      countPlans: (locationId: string) =>
        api.get<CountPlan[]>('/admin/inv/count-plans', { query: { locationId, status: 'in_progress' } }),
      binCount: (planId: string, binCode: string) =>
        api.get<BinCount>(`/store/wms/count-plans/${planId}/bins/${encodeURIComponent(binCode)}`),
      submitBinCount: (
        planId: string,
        binCode: string,
        lines: { barcode?: string; skuId?: string; countedQty: number }[],
        key?: string,
      ) =>
        post<BinCount>(
          `/store/wms/count-plans/${planId}/bins/${encodeURIComponent(binCode)}/counts`,
          { lines },
          key,
        ),
    },

    inv: {
      incomingTransfers: (locationId: string) =>
        api.get<IncomingTransfer[]>('/store/transfers/incoming', { query: { locationId } }),
      transfer: (id: string) => api.get<StoreTransfer>(`/store/transfers/${id}`),
      /** AC-31: the scanned quantities, submitted once; the key is kept until it succeeds. */
      receiveTransfer: (id: string, scans: { barcode: string; qty: number }[], key?: string) =>
        post<StoreTransfer>(`/store/transfers/${id}/receive`, { scans }, key),
      adjustmentRequests: (locationId: string) =>
        api.get<AdjustmentRequest[]>('/store/adjustment-requests', { query: { locationId } }),
      requestAdjustment: (
        b: { locationId: string; reasonCode: string; note?: string; lines: AdjustmentLineIn[] },
        key?: string,
      ) => post<AdjustmentRequest>('/store/adjustment-requests', b, key),
    },

    ctl: {
      /** CTL exceptions at the store, read through the Back Office route (ctl.exception.view, scoped by CTL). */
      storeExceptions: (locationId: string) =>
        api.get<StoreException[]>('/admin/ctl/exceptions', { query: { locationId, status: 'active' } }),
    },

    hr: {
      punch: (b: PunchIn, key?: string) => post<unknown>('/store/hr/punch', b, key),
      attendance: (from: string, to: string) =>
        api.get<MyAttendance>('/store/hr/me/attendance', { query: { from, to } }),
    },
  };
}

export type Endpoints = ReturnType<typeof endpoints>;
