import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/platform/config/env.js';
import { cookieSecure, readCookie } from '../src/platform/iam/session-cookie.js';
import { otpCode, phone } from './support/crm.js';
import { Harness, PASSWORD } from './support/harness.js';
import { C } from './support/oms.js';
import { cookieAuth, refreshCookie, setCookies } from './support/session-cookie.js';

/** SECURITY_REVIEW M2 (spec §7.7): refresh tokens live only in an httpOnly, SameSite=Strict cookie. */
const h = new Harness();
beforeAll(() => h.start());
afterAll(() => h.stop());

const cookieLine = (res: Parameters<typeof setCookies>[0], name: string) =>
  setCookies(res).find((c) => c.startsWith(`${name}=`)) ?? '';

async function staffLogin() {
  const u = await h.user([{ role: 'MERCHANDISER' }]);
  const res = await h
    .http()
    .post('/api/v1/auth/login')
    .send({ email: u.email, password: PASSWORD })
    .expect(200);
  return { u, res };
}

describe('staff refresh cookie (M2)', () => {
  it('login sets an HttpOnly SameSite=Strict cookie on the auth path and keeps the token out of the body', async () => {
    const { res } = await staffLogin();
    expect(res.body.refreshToken).toBeUndefined();
    expect(res.body).toMatchObject({ accessToken: expect.any(String), expiresIn: expect.any(Number) });
    const line = cookieLine(res, 'enzi_rt');
    expect(line).toMatch(/; Path=\/api\/v1\/auth(;|$)/);
    expect(line).toMatch(/; HttpOnly(;|$)/);
    expect(line).toMatch(/; SameSite=Strict(;|$)/);
    expect(line).toMatch(/; Max-Age=43200(;|$)/); // 12 h (REFRESH_TOKEN_TTL_HOURS)
    expect(refreshCookie(res)).toHaveLength(43);
  });

  it('refreshes from the cookie, rotates it, and never returns the token in JSON', async () => {
    const { res } = await staffLogin();
    const r = await h
      .http()
      .post('/api/v1/auth/refresh')
      .set(cookieAuth(refreshCookie(res)!))
      .expect(200);
    expect(r.body.refreshToken).toBeUndefined();
    expect(r.body.accessToken).toEqual(expect.any(String));
    const next = refreshCookie(r);
    expect(next).toBeTruthy();
    expect(next).not.toBe(refreshCookie(res));
    await h
      .http()
      .get('/api/v1/auth/me')
      .set({ Authorization: `Bearer ${r.body.accessToken}` })
      .expect(200);
  });

  it('refuses a refresh token in the JSON body (the cookie is the only carrier)', async () => {
    const { res } = await staffLogin();
    const r = await h
      .http()
      .post('/api/v1/auth/refresh')
      .set('X-Requested-With', 'XMLHttpRequest')
      .send({ refreshToken: refreshCookie(res) });
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('TOKEN_INVALID');
  });

  it('requires the X-Requested-With header (CSRF) on refresh and logout', async () => {
    const { res } = await staffLogin();
    const token = refreshCookie(res)!;
    const noHeader = await h.http().post('/api/v1/auth/refresh').set('Cookie', `enzi_rt=${token}`);
    expect(noHeader.status).toBe(403);
    expect(noHeader.body.code).toBe('CSRF_HEADER_REQUIRED');
    const logout = await h.http().post('/api/v1/auth/logout').set('Cookie', `enzi_rt=${token}`);
    expect(logout.status).toBe(403);
    // The rejected calls did not consume or revoke the token.
    await h.http().post('/api/v1/auth/refresh').set(cookieAuth(token)).expect(200);
  });

  it('logout revokes the token and clears the cookie', async () => {
    const { u, res } = await staffLogin();
    const token = refreshCookie(res)!;
    const out = await h.http().post('/api/v1/auth/logout').set(cookieAuth(token)).expect(204);
    const line = cookieLine(out, 'enzi_rt');
    expect(line).toMatch(/^enzi_rt=;/);
    expect(line).toMatch(/; Max-Age=0(;|$)/);
    expect(line).toMatch(/; Path=\/api\/v1\/auth(;|$)/);
    const row = await h.db.one<{ revoked: boolean }>(
      `SELECT revoked_at IS NOT NULL AS revoked FROM iam.refresh_token WHERE user_id = $1
       ORDER BY created_at DESC LIMIT 1`,
      [u.id],
    );
    expect(row!.revoked).toBe(true);
    const again = await h.http().post('/api/v1/auth/refresh').set(cookieAuth(token));
    expect(again.status).toBe(401);
    // Logout without a cookie still clears it (idempotent).
    await h.http().post('/api/v1/auth/logout').set('X-Requested-With', 'XMLHttpRequest').expect(204);
  });

  it('refresh without a cookie is a 401', async () => {
    const r = await h.http().post('/api/v1/auth/refresh').set('X-Requested-With', 'XMLHttpRequest');
    expect(r.status).toBe(401);
  });
});

describe('customer refresh cookie (M2)', () => {
  async function customerLogin() {
    const ph = phone();
    const req = await h.http().post(`${C}/auth/otp/request`).send({ phone: ph }).expect(200);
    return h
      .http()
      .post(`${C}/auth/otp/verify`)
      .send({ phone: ph, challengeId: req.body.challengeId, code: await otpCode(h, req.body.challengeId) })
      .expect(200);
  }

  it('OTP sign-in sets the customer cookie on the commerce auth path; refresh and logout use it', async () => {
    const v = await customerLogin();
    expect(v.body.refreshToken).toBeUndefined();
    expect(v.body.customerToken).toEqual(expect.any(String));
    const line = cookieLine(v, 'enzi_crt');
    expect(line).toMatch(/; Path=\/api\/v1\/commerce\/auth(;|$)/);
    expect(line).toMatch(/; HttpOnly(;|$)/);
    expect(line).toMatch(/; SameSite=Strict(;|$)/);
    expect(line).toMatch(/; Max-Age=2592000(;|$)/); // 30 days (spec §7.7)
    const token = refreshCookie(v, 'enzi_crt')!;

    const noCsrf = await h.http().post(`${C}/auth/refresh`).set('Cookie', `enzi_crt=${token}`);
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.code).toBe('CSRF_HEADER_REQUIRED');

    const r = await h.http().post(`${C}/auth/refresh`).set(cookieAuth(token, 'enzi_crt')).expect(200);
    expect(r.body.refreshToken).toBeUndefined();
    await h
      .http()
      .get(`${C}/me`)
      .set({ Authorization: `Bearer ${r.body.customerToken}` })
      .expect(200);
    const next = refreshCookie(r, 'enzi_crt')!;
    expect(next).not.toBe(token);
    // Reuse of the rotated token revokes the whole chain.
    expect((await h.http().post(`${C}/auth/refresh`).set(cookieAuth(token, 'enzi_crt'))).status).toBe(401);
    expect((await h.http().post(`${C}/auth/refresh`).set(cookieAuth(next, 'enzi_crt'))).status).toBe(401);

    const v2 = await customerLogin();
    const t2 = refreshCookie(v2, 'enzi_crt')!;
    const out = await h.http().post(`${C}/auth/logout`).set(cookieAuth(t2, 'enzi_crt')).expect(204);
    expect(cookieLine(out, 'enzi_crt')).toMatch(/^enzi_crt=;.*Max-Age=0/);
    expect((await h.http().post(`${C}/auth/refresh`).set(cookieAuth(t2, 'enzi_crt'))).status).toBe(401);
  });

  it('a staff cookie is not a customer session', async () => {
    const { res } = await staffLogin();
    const r = await h
      .http()
      .post(`${C}/auth/refresh`)
      .set(cookieAuth(refreshCookie(res)!, 'enzi_crt'));
    expect(r.status).toBe(401);
  });
});

describe('cookie settings', () => {
  const env = (p: Partial<Env>) => p as Env;
  it('Secure is on by default outside development and test, and can be switched off', () => {
    expect(cookieSecure(env({ NODE_ENV: 'production' }))).toBe(true);
    expect(cookieSecure(env({ NODE_ENV: 'staging' }))).toBe(true);
    expect(cookieSecure(env({ NODE_ENV: 'development' }))).toBe(false);
    expect(cookieSecure(env({ NODE_ENV: 'test' }))).toBe(false);
    expect(cookieSecure(env({ NODE_ENV: 'production', AUTH_COOKIE_SECURE: false }))).toBe(false);
    expect(cookieSecure(env({ NODE_ENV: 'development', AUTH_COOKIE_SECURE: true }))).toBe(true);
  });
  it('reads one cookie out of a Cookie header', () => {
    expect(readCookie('a=1; enzi_rt=abc%2Bd; b=2', 'enzi_rt')).toBe('abc+d');
    expect(readCookie('enzi_rtx=1', 'enzi_rt')).toBeNull();
    expect(readCookie(undefined, 'enzi_rt')).toBeNull();
  });
});
