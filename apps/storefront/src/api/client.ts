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
}

const TOKEN_KEY = 'enzi.customerToken';

/** The customer token (spec §8.2 "customer / guest token") kept in localStorage until it expires. */
export const browserTokenStore: TokenStore = {
  get() {
    const raw = localStorage.getItem(TOKEN_KEY);
    if (!raw) return null;
    try {
      const v = JSON.parse(raw) as { token: string; expiresAt: number };
      if (v.expiresAt > Date.now()) return v.token;
    } catch {
      /* fall through */
    }
    localStorage.removeItem(TOKEN_KEY);
    return null;
  },
  set(token, expiresInSeconds) {
    localStorage.setItem(
      TOKEN_KEY,
      JSON.stringify({ token, expiresAt: Date.now() + expiresInSeconds * 1000 }),
    );
  },
  clear() {
    localStorage.removeItem(TOKEN_KEY);
  },
};

export interface ClientOptions {
  baseUrl?: string;
  tokens: TokenStore;
  fetch?: typeof fetch;
}

/** Thin fetch wrapper for `/api/v1/commerce/*`: bearer customer token, JSON in and out, problem+json errors. */
export class CommerceClient {
  private readonly baseUrl: string;
  private readonly listeners = new Set<() => void>();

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

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string | undefined>,
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json, application/problem+json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const token = this.tokens.get();
    if (token) headers.Authorization = `Bearer ${token}`;
    let url = `${this.baseUrl}${path}`;
    if (query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) if (v) qs.set(k, v);
      const s = qs.toString();
      if (s) url += `?${s}`;
    }
    const init: RequestInit = { method, headers };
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
      if (err.status === 401 && token && err.code === 'OMS_SESSION_INVALID') {
        this.tokens.clear();
        for (const fn of this.listeners) fn();
      }
      throw err;
    }
    return data as T;
  }
}
