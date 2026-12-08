import type { Response } from 'supertest';

/** The raw Set-Cookie lines of a response. */
export function setCookies(res: Response): string[] {
  const v = res.headers['set-cookie'] as string | string[] | undefined;
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

/** The refresh token the API put in its httpOnly cookie (SECURITY_REVIEW M2), or null. */
export function refreshCookie(res: Response, name = 'enzi_rt'): string | null {
  const line = setCookies(res).find((c) => c.startsWith(`${name}=`));
  if (!line) return null;
  const value = decodeURIComponent(line.slice(name.length + 1).split(';')[0]!);
  return value || null;
}

/** Headers a browser front end sends to the cookie-authenticated refresh and logout endpoints. */
export const cookieAuth = (token: string, name = 'enzi_rt') => ({
  Cookie: `${name}=${encodeURIComponent(token)}`,
  'X-Requested-With': 'XMLHttpRequest',
});
