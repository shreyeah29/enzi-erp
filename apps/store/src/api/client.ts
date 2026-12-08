import { Problem } from '@enzi/contracts';
import type { ZodType } from 'zod';
import type { TokenPair, TokenStore } from './tokens.js';

/**
 * Sent on every call. `/auth/refresh` and `/auth/logout` authenticate by the httpOnly refresh cookie and refuse a
 * request without it (CSRF defence on top of SameSite=Strict, SECURITY_REVIEW M2).
 */
export const CSRF_HEADERS = { 'X-Requested-With': 'XMLHttpRequest' } as const;

/** A failed API call, carrying the RFC 7807 problem the API returned (spec §7.5). */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail: string | undefined;
  readonly requestId: string | undefined;
  readonly fieldErrors: { field: string; message: string }[];

  constructor(problem: Problem) {
    super(problem.title);
    this.name = 'ApiError';
    this.status = problem.status;
    this.code = problem.code;
    this.title = problem.title;
    this.detail = problem.detail;
    this.requestId = problem.requestId;
    this.fieldErrors = problem.errors ?? [];
  }

  /** Parsed `detail` when the API put a JSON object there (AppError details). */
  get details(): Record<string, unknown> | undefined {
    if (!this.detail) return undefined;
    try {
      const v: unknown = JSON.parse(this.detail);
      return v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
}

export const isApiError = (e: unknown): e is ApiError => e instanceof ApiError;

/** Build an ApiError from any response body; non-problem bodies get a synthetic `HTTP_<status>` code. */
export function problemFromBody(status: number, body: unknown, statusText = ''): ApiError {
  const parsed = Problem.safeParse(body);
  if (parsed.success) return new ApiError(parsed.data);
  return new ApiError({
    type: 'about:blank',
    title: statusText || `Request failed with status ${status}`,
    status,
    code: `HTTP_${status}`,
  });
}

export type Query = Record<string, string | number | boolean | null | undefined>;

export interface RequestOptions<T> {
  body?: unknown;
  query?: Query;
  /** Row version for optimistic locking; sent as `If-Match`. */
  ifMatch?: number | string;
  signal?: AbortSignal;
  /** Attach the bearer token and refresh on 401 (default true). */
  auth?: boolean;
  /** Optional Zod schema the response must satisfy. */
  schema?: ZodType<T>;
  headers?: Record<string, string>;
  /**
   * Idempotency-Key for the request (spec §7.5). Store POSTs require one. Generate it once per user action and pass
   * the same key when the action is retried, so the API applies it only once.
   */
  idempotencyKey?: string;
}

export interface ApiClientOptions {
  baseUrl?: string;
  tokens: TokenStore;
  fetch?: typeof fetch;
  /** Called when the refresh token is rejected; the user must sign in again. */
  onSessionExpired?: () => void;
  /** Called when the API answers 403 MFA_ENROLMENT_REQUIRED. */
  onMfaEnrolmentRequired?: () => void;
  /** Automatic retries of a request that carries an Idempotency-Key when the network fails (default 2). */
  networkRetries?: number;
  /** Delay before automatic retry n is `retryDelayMs * n` (default 800 ms). */
  retryDelayMs?: number;
  /**
   * The device token (spec §7.7, §10.2, `X-Device-Token`). Sent on every request when the device is enrolled: the API
   * checks it on session open and sale / return completion, and a staff PIN session is bound to the device, so every
   * call of that session (including `/auth/refresh` and `/auth/me`) must carry it.
   */
  deviceToken?: () => string | null;
}

/** A fresh Idempotency-Key (the API accepts 8-100 characters of [A-Za-z0-9_-]). */
export function newIdempotencyKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const NO_REFRESH_PATHS = ['/auth/login', '/auth/pin-login', '/auth/refresh', '/auth/logout'];

/**
 * Typed API client (copied from ENZI Field, spec §7.5): bearer token, single-flight refresh on 401, problem+json
 * parsing, If-Match, Idempotency-Key on POSTs and automatic retries of idempotent requests when the network drops
 * (the same key is reused, so the API applies the action once). Store additions: the `X-Device-Token` header on
 * every call (PIN sessions are device-bound), and a generated Idempotency-Key for any `/store/*` POST that was not given one (the API requires
 * a key there; actions that the user may retry pass their own key so the retry reuses it).
 * All paths are relative to `/api/v1`.
 */
export type SessionEvent = 'session_expired' | 'mfa_enrolment_required';

export class ApiClient {
  private refreshing: Promise<boolean> | null = null;
  private readonly baseUrl: string;
  private readonly listeners = new Set<(e: SessionEvent) => void>();

  constructor(private readonly opts: ApiClientOptions) {
    this.baseUrl = opts.baseUrl ?? '/api/v1';
  }

  /** Listen for session events (the auth provider uses this to show sign-in or MFA enrolment). */
  subscribe(fn: (e: SessionEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(e: SessionEvent) {
    if (e === 'session_expired') this.opts.onSessionExpired?.();
    else this.opts.onMfaEnrolmentRequired?.();
    for (const fn of this.listeners) fn(e);
  }

  get tokens(): TokenStore {
    return this.opts.tokens;
  }

  get<T>(path: string, o: RequestOptions<T> = {}) {
    return this.request<T>('GET', path, o);
  }
  post<T>(path: string, body?: unknown, o: RequestOptions<T> = {}) {
    return this.request<T>('POST', path, { ...o, body });
  }
  patch<T>(path: string, body?: unknown, o: RequestOptions<T> = {}) {
    return this.request<T>('PATCH', path, { ...o, body });
  }
  delete<T>(path: string, o: RequestOptions<T> = {}) {
    return this.request<T>('DELETE', path, o);
  }

  async request<T>(method: string, path: string, o: RequestOptions<T> = {}): Promise<T> {
    const auth = o.auth ?? true;
    if (method === 'POST' && !o.idempotencyKey && path.startsWith('/store/'))
      o = { ...o, idempotencyKey: newIdempotencyKey() };
    let { res, token } = await this.send(method, path, o, auth);
    if (res.status === 401 && auth && token && !NO_REFRESH_PATHS.includes(path)) {
      // Another request may already have refreshed while this one was in flight: then just retry.
      const current = this.tokens.getAccessToken();
      const ok = current && current !== token ? true : await this.refresh();
      if (ok) ({ res, token } = await this.send(method, path, o, auth));
    }
    return this.read<T>(res, o.schema);
  }

  /**
   * Get a new access token from the httpOnly refresh cookie (the browser sends it; this code never sees it).
   * Concurrent callers share one request (single flight), because refresh tokens rotate and reusing one revokes the
   * whole chain. `quiet`: resuming on app start, where "no session" is normal and is not reported as an expiry.
   */
  refresh(opts: { quiet?: boolean } = {}): Promise<boolean> {
    if (!this.refreshing) {
      this.refreshing = this.doRefresh(opts.quiet ?? false).finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async doRefresh(quiet: boolean): Promise<boolean> {
    try {
      const { res } = await this.send('POST', '/auth/refresh', {}, false);
      if (!res.ok) throw await this.toError(res);
      const pair = (await res.json()) as TokenPair;
      this.tokens.set({ accessToken: pair.accessToken });
      return true;
    } catch (e) {
      // A network failure keeps the access token so the user can retry; a rejected cookie ends the session.
      if (e instanceof ApiError && e.code !== 'NETWORK_ERROR') {
        this.tokens.clear();
        if (!quiet) this.emit('session_expired');
      }
      return false;
    }
  }

  /** Send, retrying network failures when the request is idempotent (it carries an Idempotency-Key). */
  private async send(
    method: string,
    path: string,
    o: RequestOptions<unknown>,
    auth: boolean,
  ): Promise<{ res: Response; token: string | null }> {
    const retries = o.idempotencyKey ? (this.opts.networkRetries ?? 2) : 0;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.sendOnce(method, path, o, auth);
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'NETWORK_ERROR' || attempt >= retries) throw e;
        await sleep((this.opts.retryDelayMs ?? 800) * (attempt + 1));
      }
    }
  }

  private async sendOnce(
    method: string,
    path: string,
    o: RequestOptions<unknown>,
    auth: boolean,
  ): Promise<{ res: Response; token: string | null }> {
    const headers: Record<string, string> = {
      Accept: 'application/json, application/problem+json',
      ...CSRF_HEADERS,
    };
    if (o.body !== undefined) headers['Content-Type'] = 'application/json';
    if (o.ifMatch !== undefined) headers['If-Match'] = String(o.ifMatch);
    if (o.idempotencyKey) headers['Idempotency-Key'] = o.idempotencyKey;
    const token = auth ? this.tokens.getAccessToken() : null;
    if (token) headers.Authorization = `Bearer ${token}`;
    const device = this.opts.deviceToken?.() ?? null;
    if (device) headers['X-Device-Token'] = device;
    Object.assign(headers, o.headers);
    // same-origin: the refresh cookie is sent to our own API (dev proxy or the same host) and nowhere else.
    const init: RequestInit = { method, headers, credentials: 'same-origin' };
    if (o.body !== undefined) init.body = JSON.stringify(o.body);
    if (o.signal) init.signal = o.signal;
    const doFetch = this.opts.fetch ?? globalThis.fetch;
    try {
      return { res: await doFetch(this.url(path, o.query), init), token };
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') throw e;
      throw new ApiError({
        type: 'about:blank',
        title: 'Cannot reach the ENZI API. Check your connection and try again.',
        status: 0,
        code: 'NETWORK_ERROR',
      });
    }
  }

  private url(path: string, query?: Query): string {
    if (/^https?:\/\//.test(path)) return path;
    let url = `${this.baseUrl}${path}`;
    if (query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query))
        if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      const s = qs.toString();
      if (s) url += `?${s}`;
    }
    return url;
  }

  private async read<T>(res: Response, schema?: ZodType<T>): Promise<T> {
    if (!res.ok) {
      const err = await this.toError(res);
      if (err.status === 403 && err.code === 'MFA_ENROLMENT_REQUIRED') this.emit('mfa_enrolment_required');
      throw err;
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    const data: unknown = text ? JSON.parse(text) : undefined;
    if (!schema) return data as T;
    const parsed = schema.safeParse(data);
    if (!parsed.success) {
      throw new ApiError({
        type: 'about:blank',
        title: 'The API response did not match the expected contract',
        status: res.status,
        code: 'CONTRACT_MISMATCH',
        detail: parsed.error.message,
      });
    }
    return parsed.data;
  }

  private async toError(res: Response): Promise<ApiError> {
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    return problemFromBody(res.status, body, res.statusText);
  }
}
