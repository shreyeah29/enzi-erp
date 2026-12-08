import { Problem } from '@enzi/contracts';

/** A failed Commerce API call, carrying the RFC 7807 problem the API returned (spec §7.5). */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: string | undefined;
  readonly fieldErrors: { field: string; message: string }[];

  constructor(p: Problem) {
    super(p.title);
    this.name = 'ApiError';
    this.status = p.status;
    this.code = p.code;
    this.detail = p.detail;
    this.fieldErrors = p.errors ?? [];
  }
}

export const isApiError = (e: unknown): e is ApiError => e instanceof ApiError;

/** Plain-language message for a failed call: the API's title, plus the first field error when there is one. */
export function errorMessage(e: unknown): string {
  if (isApiError(e)) {
    const f = e.fieldErrors[0];
    return f ? `${e.message} (${f.field}: ${f.message})` : e.message;
  }
  return e instanceof Error ? e.message : 'Something went wrong. Please try again.';
}

export interface TokenStore {
  get(): string | null;
  set(token: string, expiresInSeconds: number): void;
  clear(): void;
  /** A token was set and has run out (it can be renewed from the refresh cookie). */
  expired(): boolean;
}

/**
 * The customer token (spec §8.2 "customer / guest token") kept in memory only (SECURITY_REVIEW M2). The 30-day
 * refresh token is an `HttpOnly; Secure; SameSite=Strict` cookie scoped to `/api/v1/commerce/auth`, which page
 * scripts cannot read; after a reload the app gets a new customer token from `/auth/refresh`.
 */
export class MemoryTokenStore implements TokenStore {
  private token: string | null = null;
  private expiresAt = 0;
  get() {
    return this.token && this.expiresAt > Date.now() ? this.token : null;
  }
  set(token: string, expiresInSeconds: number) {
    this.token = token;
    this.expiresAt = Date.now() + expiresInSeconds * 1000;
  }
  clear() {
    this.token = null;
    this.expiresAt = 0;
  }
  expired() {
    return this.token !== null && this.expiresAt <= Date.now();
  }
}

/** Remove the customer token older builds kept in localStorage (before SECURITY_REVIEW M2). */
export function forgetStoredCustomerToken(): void {
  try {
    localStorage.removeItem('enzi.customerToken');
  } catch {
    // storage unavailable: nothing to remove
  }
}

/** Sent on every call: `/auth/refresh` and `/auth/logout` refuse a request without it (CSRF defence). */
export const CSRF_HEADERS = { 'X-Requested-With': 'XMLHttpRequest' } as const;

/** A fresh Idempotency-Key ([A-Za-z0-9_-], 8-100 characters, as the API checks). */
export function newIdempotencyKey(): string {
  return (
    globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  );
}

export interface ClientOptions {
  baseUrl?: string;
  tokens: TokenStore;
  fetch?: typeof fetch;
}

/** Thin fetch wrapper for `/api/v1/commerce/*`: bearer customer token, JSON in and out, problem+json errors. */
export class CommerceClient {
  private readonly baseUrl: string;
  private readonly listeners = new Set<() => void>();
  private refreshing: Promise<boolean> | null = null;

  constructor(private readonly opts: ClientOptions) {
    this.baseUrl = opts.baseUrl ?? '/api/v1/commerce';
  }

  get tokens(): TokenStore {
    return this.opts.tokens;
  }

  /** Listen for the API rejecting the customer token (expired or invalid), to show the signed-out state. */
  onSessionInvalid(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  get<T>(path: string, query?: Record<string, string | undefined>) {
    return this.request<T>('GET', path, undefined, query);
  }

  post<T>(path: string, body?: unknown) {
    return this.request<T>('POST', path, body ?? {});
  }

  /**
   * Get a new customer token from the httpOnly refresh cookie (single flight: the token rotates on every use).
   * False when there is no valid session; the in-memory token is then cleared.
   */
  refresh(): Promise<boolean> {
    this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<boolean> {
    try {
      const t = await this.send<{ customerToken: string; expiresIn: number }>('POST', '/auth/refresh', false);
      this.tokens.set(t.customerToken, t.expiresIn);
      return true;
    } catch (e) {
      if (isApiError(e) && e.code !== 'NETWORK_ERROR') this.tokens.clear();
      return false;
    }
  }

  /** End the session: the API revokes the refresh token and clears its cookie. */
  async logout(): Promise<void> {
    try {
      await this.send<void>('POST', '/auth/logout', false);
    } finally {
      this.tokens.clear();
    }
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string | undefined>,
  ): Promise<T> {
    // The in-memory token ran out while the tab stayed open: renew it from the cookie before calling.
    if (!this.tokens.get() && this.tokens.expired() && !(await this.refresh()) && !this.tokens.expired())
      for (const fn of this.listeners) fn(); // the cookie was refused: the session is over
    const hadSession = !!this.tokens.get();
    // The Commerce API requires an Idempotency-Key on every POST outside /auth (spec §7.5). One key per call, reused
    // by the retry after a token refresh, so a replayed request is not applied twice.
    const key = method === 'POST' && !path.startsWith('/auth/') ? newIdempotencyKey() : undefined;
    try {
      return await this.send<T>(method, path, true, body, query, key);
    } catch (e) {
      if (!hadSession || !isApiError(e) || e.status !== 401 || e.code !== 'OMS_SESSION_INVALID') throw e;
      // The API refused the token: one refresh from the cookie, then retry once.
      if (await this.refresh()) return this.send<T>(method, path, true, body, query, key);
      for (const fn of this.listeners) fn();
      throw e;
    }
  }

  private async send<T>(
    method: string,
    path: string,
    auth: boolean,
    body?: unknown,
    query?: Record<string, string | undefined>,
    idempotencyKey?: string,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json, application/problem+json',
      ...CSRF_HEADERS,
    };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const token = auth ? this.tokens.get() : null;
    if (token) headers.Authorization = `Bearer ${token}`;
    let url = `${this.baseUrl}${path}`;
    if (query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) if (v) qs.set(k, v);
      const s = qs.toString();
      if (s) url += `?${s}`;
    }
    // same-origin: the refresh cookie goes to our own API only.
    const init: RequestInit = { method, headers, credentials: 'same-origin' };
    if (body !== undefined) init.body = JSON.stringify(body);
    let res: Response;
    try {
      res = await (this.opts.fetch ?? globalThis.fetch)(url, init);
    } catch {
      throw new ApiError({
        type: 'about:blank',
        title: 'We could not reach ENZI. Check your connection and try again.',
        status: 0,
        code: 'NETWORK_ERROR',
      });
    }
    const text = await res.text();
    let data: unknown = undefined;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
    }
    if (!res.ok) {
      const parsed = Problem.safeParse(data);
      const err = parsed.success
        ? new ApiError(parsed.data)
        : new ApiError({
            type: 'about:blank',
            title: res.statusText || `Request failed (${res.status})`,
            status: res.status,
            code: `HTTP_${res.status}`,
          });
      if (err.status === 401 && token && err.code === 'OMS_SESSION_INVALID') this.tokens.clear();
      throw err;
    }
    return data as T;
  }
}
