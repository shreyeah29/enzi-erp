/**
 * Token storage for the Back Office session.
 *
 * Trade-off (documented on purpose): the access token lives only in memory, so a script injected into the page
 * cannot read it from storage and it disappears when the tab closes. The refresh token is kept in
 * `sessionStorage` so a page reload in the same tab keeps the user signed in; it is scoped to the tab and cleared
 * when the tab closes. sessionStorage is still readable by any script running on the origin (XSS), which an
 * httpOnly cookie would prevent. Spec §7.7 asks for an httpOnly refresh cookie; that needs an API change
 * (Set-Cookie on /auth/login and /auth/refresh) and will replace this store when the API supports it. Refresh
 * tokens rotate on every use and reuse revokes the whole chain, which limits the damage of a stolen token.
 */
export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export interface TokenStore {
  getAccessToken(): string | null;
  getRefreshToken(): string | null;
  set(pair: TokenPair): void;
  clear(): void;
}

const REFRESH_KEY = 'enzi.bo.refreshToken';

export class BrowserTokenStore implements TokenStore {
  private accessToken: string | null = null;

  constructor(private readonly storage: Storage | undefined = globalThis.sessionStorage) {}

  getAccessToken(): string | null {
    return this.accessToken;
  }

  getRefreshToken(): string | null {
    try {
      return this.storage?.getItem(REFRESH_KEY) ?? null;
    } catch {
      return null;
    }
  }

  set(pair: TokenPair): void {
    this.accessToken = pair.accessToken;
    try {
      this.storage?.setItem(REFRESH_KEY, pair.refreshToken);
    } catch {
      // Storage may be unavailable (private mode quotas); the session then lasts until reload.
    }
  }

  clear(): void {
    this.accessToken = null;
    try {
      this.storage?.removeItem(REFRESH_KEY);
    } catch {
      // ignore
    }
  }
}

/** In-memory store for tests. */
export class MemoryTokenStore implements TokenStore {
  constructor(
    private access: string | null = null,
    private refresh: string | null = null,
  ) {}
  getAccessToken() {
    return this.access;
  }
  getRefreshToken() {
    return this.refresh;
  }
  set(p: TokenPair) {
    this.access = p.accessToken;
    this.refresh = p.refreshToken;
  }
  clear() {
    this.access = null;
    this.refresh = null;
  }
}
