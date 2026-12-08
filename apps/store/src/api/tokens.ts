/**
 * Token storage for the staff session (spec §7.7, SECURITY_REVIEW M2).
 *
 * - The access token lives only in memory: a script injected into the page cannot read it from storage, and it is
 *   gone when the tab closes or reloads.
 * - The refresh token never reaches JavaScript. The API sets it as an `HttpOnly; Secure; SameSite=Strict` cookie
 *   scoped to `/api/v1/auth`; the browser sends it only to `/auth/refresh` and `/auth/logout`, and the client adds
 *   the `X-Requested-With` header those endpoints require (CSRF defence).
 * - After a reload the app calls `/auth/refresh`, which reads the cookie and returns a new access token.
 */
export interface TokenPair {
  accessToken: string;
}

export interface TokenStore {
  getAccessToken(): string | null;
  set(pair: TokenPair): void;
  clear(): void;
}

/** The only token store: the access token in memory. */
export class MemoryTokenStore implements TokenStore {
  constructor(private access: string | null = null) {}
  getAccessToken() {
    return this.access;
  }
  set(p: TokenPair) {
    this.access = p.accessToken;
  }
  clear() {
    this.access = null;
  }
}

/** Remove the refresh token older builds kept in web storage (before SECURITY_REVIEW M2). */
export function forgetStoredRefreshToken(): void {
  for (const storage of [globalThis.localStorage, globalThis.sessionStorage]) {
    try {
      storage?.removeItem('enzi.store.refreshToken');
    } catch {
      // storage unavailable: nothing to remove
    }
  }
}
