import { ApiError, type ApiClient } from './client.js';
import {
  type Attachment,
  type Claim,
  type ClaimDetail,
  type DefectIn,
  type DefectType,
  type FileObject,
  type InspectionDetail,
  type InspectionSummary,
  type LineIn,
  MeSchema,
  MfaEnrolSchema,
  type MyAttendance,
  type PieceIn,
  type ProductionOrder,
  type ProductionOrderDetail,
  type ProgressIn,
  type PunchIn,
  type SubmitIn,
  TokenPairSchema,
  type Trip,
  type TripDetail,
  type TripIn,
  type UploadIntent,
} from './types.js';

/** Where an upload intent is created: the platform files endpoint, or the production field endpoint. */
export type UploadChannel = 'files' | 'prd';

/**
 * One function per endpoint ENZI Field calls (paths relative to /api/v1). Every POST takes the Idempotency-Key of
 * the user action it belongs to (`key`); callers keep the key until the action succeeds so a retry reuses it.
 */
export function endpoints(api: ApiClient) {
  const post = <T>(path: string, body: unknown, key: string) =>
    api.post<T>(path, body, { idempotencyKey: key });

  /**
   * Upload one file: intent, direct PUT of the bytes, confirm (platform doc, spec §7.8). The intent and confirm
   * POSTs reuse the action's key: the API scopes keys by path, so they do not collide.
   */
  async function upload(
    file: Blob,
    name: string,
    channel: UploadChannel,
    key: string,
    retentionClass?: string,
  ) {
    const meta = {
      originalName: name || 'photo.jpg',
      mimeType: file.type || 'application/octet-stream',
      sizeBytes: file.size,
    };
    const base = channel === 'prd' ? '/field/prd/files' : '/admin/files';
    const intent = await post<UploadIntent>(
      base,
      channel === 'files' && retentionClass ? { ...meta, retentionClass } : meta,
      key,
    );
    await putBytes(intent.uploadUrl, file);
    return post<FileObject>(`${base}/${intent.file.id}/confirm`, undefined, key);
  }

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
    upload,
    qa: {
      defectTypes: () => api.get<DefectType[]>('/field/qa/defect-types'),
      inspections: (status?: string) =>
        api.get<InspectionSummary[]>('/field/qa/inspections', { query: { status } }),
      get: (id: string) => api.get<InspectionDetail>(`/field/qa/inspections/${id}`),
      start: (id: string, key: string) =>
        post<InspectionDetail>(`/field/qa/inspections/${id}/start`, undefined, key),
      setDefects: (id: string, defects: DefectIn[], key: string) =>
        post<InspectionDetail>(`/field/qa/inspections/${id}/defects`, { defects }, key),
      setMeasurements: (id: string, pieces: PieceIn[], key: string) =>
        post<InspectionDetail>(`/field/qa/inspections/${id}/measurements`, { pieces }, key),
      addPhoto: (id: string, b: { fileId: string; capturedAt?: string; caption?: string }, key: string) =>
        post<Attachment>(`/field/qa/inspections/${id}/photos`, b, key),
      submit: (id: string, b: SubmitIn, key: string) =>
        post<InspectionDetail>(`/field/qa/inspections/${id}/submit`, b, key),
    },
    prd: {
      orders: () => api.get<ProductionOrder[]>('/field/prd/orders'),
      order: (poId: string) => api.get<ProductionOrderDetail>(`/field/prd/orders/${poId}`),
      addProgress: (poId: string, b: ProgressIn, key: string) =>
        post<unknown>(`/field/prd/orders/${poId}/updates`, b, key),
    },
    me: {
      attendance: (from: string, to: string) =>
        api.get<MyAttendance>('/field/me/attendance', { query: { from, to } }),
      punch: (b: PunchIn, key: string) => post<unknown>('/field/me/punch', b, key),
      trips: () => api.get<Trip[]>('/field/me/trips'),
      trip: (id: string) => api.get<TripDetail>(`/field/me/trips/${id}`),
      createTrip: (b: TripIn, key: string) => post<Trip>('/field/me/trips', b, key),
      tripAction: (id: string, action: 'submit' | 'cancel' | 'close', key: string) =>
        post<unknown>(`/field/me/trips/${id}/${action}`, undefined, key),
      requestTopup: (tripId: string, b: { amount: string; reason: string }, key: string) =>
        post<unknown>(`/field/me/trips/${tripId}/topups`, b, key),
      cancelTopup: (id: string, key: string) =>
        post<unknown>(`/field/me/topups/${id}/cancel`, undefined, key),
      claims: () => api.get<Claim[]>('/field/me/claims'),
      claim: (id: string) => api.get<ClaimDetail>(`/field/me/claims/${id}`),
      createClaim: (b: { tripId?: string | null; description?: string }, key: string) =>
        post<Claim>('/field/me/claims', b, key),
      addLine: (claimId: string, b: LineIn, key: string) =>
        post<unknown>(`/field/me/claims/${claimId}/lines`, b, key),
      removeLine: (claimId: string, lineId: string) =>
        api.delete<unknown>(`/field/me/claims/${claimId}/lines/${lineId}`),
      claimAction: (id: string, action: 'submit' | 'withdraw', key: string) =>
        post<unknown>(`/field/me/claims/${id}/${action}`, undefined, key),
    },
  };
}
export type Endpoints = ReturnType<typeof endpoints>;

/**
 * PUT the bytes to the upload URL. The local-disk storage signs URLs on the API's own origin; those are sent
 * same-origin (through the dev proxy or the same host in production). Object-store URLs are used as given.
 */
export async function putBytes(uploadUrl: string, file: Blob): Promise<void> {
  let url = uploadUrl;
  try {
    const u = new URL(uploadUrl, globalThis.location?.href ?? 'http://localhost');
    if (u.pathname.startsWith('/api/v1/files/blob')) url = `${u.pathname}${u.search}`;
  } catch {
    // keep the URL as given
  }
  let res: Response;
  try {
    res = await fetch(url, { method: 'PUT', body: file });
  } catch {
    throw new ApiError({
      type: 'about:blank',
      title: 'The photo could not be uploaded. Check your connection and try again.',
      status: 0,
      code: 'NETWORK_ERROR',
    });
  }
  if (!res.ok)
    throw new ApiError({
      type: 'about:blank',
      title: 'The upload was rejected by storage',
      status: res.status,
      code: `UPLOAD_${res.status}`,
    });
}
