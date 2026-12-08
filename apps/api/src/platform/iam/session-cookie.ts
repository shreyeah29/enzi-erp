import type { Env } from '../config/env.js';
import { AppError } from '../errors/app-error.js';

/**
 * Refresh tokens travel only in an `HttpOnly; Secure; SameSite=Strict` cookie scoped to the auth path (spec §7.7,
 * SECURITY_REVIEW M2). Scripts on the page never see them; the access token stays in memory in the front ends.
 */
export interface RefreshCookie {
  name: string;
  /** Cookie path, including the /api/v1 prefix: the browser sends it only to these routes. */
  path: string;
}

/** Staff sessions (Back Office, Field, Store). */
export const STAFF_REFRESH_COOKIE: RefreshCookie = { name: 'enzi_rt', path: '/api/v1/auth' };
/** Storefront customer sessions. */
export const CUSTOMER_REFRESH_COOKIE: RefreshCookie = { name: 'enzi_crt', path: '/api/v1/commerce/auth' };

/**
 * CSRF defence for the cookie-authenticated endpoints (refresh, logout), on top of SameSite=Strict: a custom header
 * that a cross-site form or link cannot send, and that a cross-origin script can send only after a CORS preflight,
 * which the API refuses (CORS is off).
 */
export const CSRF_HEADER = 'x-requested-with';

/** The parts of an Express response this file uses. */
export interface CookieResponse {
  append(field: string, value: string): unknown;
}

/** `Secure` is on unless AUTH_COOKIE_SECURE=false; the default is off only for NODE_ENV development and test. */
export function cookieSecure(env: Env): boolean {
  return env.AUTH_COOKIE_SECURE ?? !(env.NODE_ENV === 'development' || env.NODE_ENV === 'test');
}

function serialize(c: RefreshCookie, value: string, maxAgeSeconds: number, secure: boolean): string {
  const parts = [
    `${c.name}=${encodeURIComponent(value)}`,
    `Path=${c.path}`,
    `Max-Age=${maxAgeSeconds}`,
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (maxAgeSeconds <= 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function setRefreshCookie(
  res: CookieResponse,
  c: RefreshCookie,
  token: string,
  maxAgeSeconds: number,
  env: Env,
): void {
  res.append('Set-Cookie', serialize(c, token, maxAgeSeconds, cookieSecure(env)));
}

export function clearRefreshCookie(res: CookieResponse, c: RefreshCookie, env: Env): void {
  res.append('Set-Cookie', serialize(c, '', 0, cookieSecure(env)));
}

/** The cookie's value from a `Cookie` request header, or null. */
export function readCookie(header: string | string[] | undefined, name: string): string | null {
  const h = Array.isArray(header) ? header.join('; ') : header;
  if (!h) return null;
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i < 0 || part.slice(0, i).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(i + 1).trim()) || null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Refuse a cookie-authenticated call without the CSRF header (403 CSRF_HEADER_REQUIRED). */
export function assertCsrfHeader(value: string | string[] | undefined): void {
  const v = Array.isArray(value) ? value[0] : value;
  if (!v || !v.trim())
    throw AppError.forbidden(
      'CSRF_HEADER_REQUIRED',
      'This request must carry the X-Requested-With header (cross-site request protection)',
    );
}

/** The refresh token from the cookie (after the CSRF check), or 401 when there is none. */
export function refreshTokenFrom(
  headers: Record<string, string | string[] | undefined>,
  c: RefreshCookie,
): string {
  assertCsrfHeader(headers[CSRF_HEADER]);
  const t = readCookie(headers.cookie, c.name);
  if (!t) throw AppError.unauthorized('No session cookie. Please sign in.', 'TOKEN_INVALID');
  return t;
}

/**
 * Move `refreshToken` from a session result into the cookie and return the rest as the JSON body. Results without a
 * refresh token pass through unchanged.
 */
export function withRefreshCookie<T extends { refreshToken?: string }>(
  res: CookieResponse,
  c: RefreshCookie,
  maxAgeSeconds: number,
  env: Env,
  result: T,
): Omit<T, 'refreshToken'> {
  const { refreshToken, ...body } = result;
  if (refreshToken) setRefreshCookie(res, c, refreshToken, maxAgeSeconds, env);
  return body;
}
