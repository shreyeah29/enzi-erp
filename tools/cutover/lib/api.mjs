// HTTP client for the ENZI API. The cut-over loader never writes SQL: every change goes through these calls, so the
// API's validation, permissions, audit log and approval workflow all apply.

export class ApiError extends Error {
  constructor(method, path, status, body) {
    const problem = body && typeof body === 'object' ? body : {};
    const fields = Array.isArray(problem.errors)
      ? `: ${problem.errors.map((e) => `${e.field || '(body)'} ${e.message}`).join('; ')}`
      : '';
    const detail = problem.detail ? ` (${problem.detail})` : '';
    super(`${problem.code ?? `HTTP_${status}`} ${problem.title ?? ''}${fields}${detail}`.trim());
    this.method = method;
    this.path = path;
    this.status = status;
    this.code = problem.code ?? `HTTP_${status}`;
    this.body = body;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One signed-in user. Give either a bearer token, or an e-mail and password (plus a TOTP code when the account has
 * MFA); with credentials the client signs in again when the access token expires during a long load.
 */
export class Api {
  constructor({ baseUrl, token, email, password, totp, label }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
    this.creds = email && password ? { email, password, ...(totp ? { totp } : {}) } : null;
    this.label = label;
    this.me = null;
  }

  async login() {
    if (!this.creds) throw new Error(`${this.label}: no token and no e-mail/password to sign in with`);
    const res = await fetch(`${this.baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(this.creds),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.accessToken) throw new ApiError('POST', '/auth/login', res.status, body);
    this.token = body.accessToken;
  }

  /** Who this client acts as: `{ id, email, roles }` (GET /auth/me). */
  async whoami() {
    if (!this.token) await this.login();
    this.me ??= await this.get('/auth/me');
    return this.me;
  }

  async request(method, path, body, { headers = {}, retry = true } = {}) {
    if (!this.token) await this.login();
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.status === 401 && this.creds && retry && attempt === 0) {
        await this.login();
        continue;
      }
      // Back off when rate-limited; writes are not retried on other errors (they may have been applied).
      if (res.status === 429 && attempt < 5) {
        await sleep(Number(res.headers.get('retry-after') ?? '1') * 1000);
        continue;
      }
      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      if (!res.ok) throw new ApiError(method, path, res.status, parsed);
      return parsed;
    }
  }

  get(path) {
    return this.request('GET', path);
  }
  post(path, body = {}) {
    return this.request('POST', path, body);
  }
  put(path, body = {}) {
    return this.request('PUT', path, body);
  }
  patch(path, body = {}) {
    return this.request('PATCH', path, body);
  }

  /** GET that returns null on 404 instead of throwing. */
  async find(path) {
    try {
      return await this.get(path);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  }
}

export const q = (params) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null && v !== '') s.set(k, String(v));
  const out = s.toString();
  return out ? `?${out}` : '';
};
