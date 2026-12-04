import { describe, expect, it, vi } from 'vitest';
import { json, problem } from '../test/utils.js';
import { ApiClient, ApiError } from './client.js';
import { MemoryTokenStore } from './tokens.js';

const pair = (n: number) => ({
  accessToken: `access-${n}`,
  refreshToken: `refresh-token-${String(n).padStart(20, '0')}`,
  expiresIn: 900,
  mfaEnrolmentRequired: false,
});

function setup(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const tokens = new MemoryTokenStore('access-0', 'refresh-token-0000000000000000000');
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init ?? {}),
  );
  const client = new ApiClient({ tokens, fetch: fetch as unknown as typeof globalThis.fetch });
  return { tokens, fetch, client };
}

const auth = (init: RequestInit) => new Headers(init.headers).get('Authorization');

describe('ApiClient', () => {
  it('sends the bearer token, JSON body, query and If-Match header', async () => {
    const { client, fetch } = setup(() => json({ ok: true }));
    await client.patch('/admin/locations/1', { name: 'X' }, { ifMatch: 3, query: { a: 'b', empty: '' } });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('/api/v1/admin/locations/1?a=b');
    expect(init!.method).toBe('PATCH');
    expect(auth(init!)).toBe('Bearer access-0');
    expect(new Headers(init!.headers).get('If-Match')).toBe('3');
    expect(init!.body).toBe('{"name":"X"}');
  });

  it('parses problem+json into a typed ApiError', async () => {
    const { client } = setup(
      () =>
        new Response(
          JSON.stringify({
            type: 'https://enzi.dev/problems/validation-failed',
            title: 'Request validation failed',
            status: 400,
            code: 'VALIDATION_FAILED',
            requestId: 'req-1',
            errors: [{ field: 'code', message: 'Required' }],
          }),
          { status: 400, headers: { 'Content-Type': 'application/problem+json' } },
        ),
    );
    const err = await client.post('/admin/legal-entities', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    const e = err as ApiError;
    expect(e.status).toBe(400);
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(e.title).toBe('Request validation failed');
    expect(e.requestId).toBe('req-1');
    expect(e.fieldErrors).toEqual([{ field: 'code', message: 'Required' }]);
  });

  it('exposes JSON details and maps non-problem bodies to HTTP_<status>', async () => {
    const { client } = setup((url) =>
      url.endsWith('/stale')
        ? new Response(
            JSON.stringify({
              type: 'x',
              title: 'Stale',
              status: 409,
              code: 'STALE_ROW_VERSION',
              detail: '{"currentVersion":4}',
            }),
            { status: 409 },
          )
        : new Response('<html>Bad gateway</html>', { status: 502, statusText: 'Bad Gateway' }),
    );
    const stale = (await client.get('/stale').catch((e: unknown) => e)) as ApiError;
    expect(stale.code).toBe('STALE_ROW_VERSION');
    expect(stale.details).toEqual({ currentVersion: 4 });
    const gw = (await client.get('/gw').catch((e: unknown) => e)) as ApiError;
    expect(gw.code).toBe('HTTP_502');
    expect(gw.title).toBe('Bad Gateway');
  });

  it('maps network failures to NETWORK_ERROR', async () => {
    const { client } = setup(() => {
      throw new TypeError('Failed to fetch');
    });
    await expect(client.get('/x')).rejects.toMatchObject({ code: 'NETWORK_ERROR', status: 0 });
  });

  it('returns undefined for 204 responses', async () => {
    const { client } = setup(() => new Response(null, { status: 204 }));
    await expect(
      client.post('/auth/logout', { refreshToken: 'x' }, { auth: false }),
    ).resolves.toBeUndefined();
  });

  it('refreshes once on 401 and retries with the new token', async () => {
    let refreshes = 0;
    const { client, fetch, tokens } = setup((url, init) => {
      if (url.endsWith('/auth/refresh')) {
        refreshes++;
        expect(JSON.parse(String(init.body))).toEqual({ refreshToken: 'refresh-token-0000000000000000000' });
        return json(pair(1));
      }
      return auth(init) === 'Bearer access-1' ? json({ ok: 1 }) : problem(401, 'TOKEN_INVALID');
    });
    await expect(client.get('/admin/users')).resolves.toEqual({ ok: 1 });
    expect(refreshes).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(tokens.getAccessToken()).toBe('access-1');
    expect(tokens.getRefreshToken()).toBe(pair(1).refreshToken);
  });

  it('shares one refresh between concurrent 401s (single flight)', async () => {
    let refreshes = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { client } = setup(async (url, init) => {
      if (url.endsWith('/auth/refresh')) {
        refreshes++;
        await gate; // hold the refresh open so all three requests pile up behind it
        return json(pair(refreshes));
      }
      return auth(init) === 'Bearer access-1' ? json({ url }) : problem(401, 'TOKEN_INVALID');
    });
    const all = Promise.all([client.get('/a'), client.get('/b'), client.get('/c')]);
    await new Promise((r) => setTimeout(r, 10));
    release();
    const results = await all;
    expect(refreshes).toBe(1);
    expect(results.map((r) => (r as { url: string }).url)).toEqual(['/api/v1/a', '/api/v1/b', '/api/v1/c']);
  });

  it('ends the session when the refresh token is rejected', async () => {
    const { client, tokens } = setup((url) =>
      url.endsWith('/auth/refresh') ? problem(401, 'TOKEN_REUSED') : problem(401, 'TOKEN_INVALID'),
    );
    const events: string[] = [];
    client.subscribe((e) => events.push(e));
    const err = (await client.get('/admin/users').catch((e: unknown) => e)) as ApiError;
    expect(err.code).toBe('TOKEN_INVALID');
    expect(tokens.getAccessToken()).toBeNull();
    expect(tokens.getRefreshToken()).toBeNull();
    expect(events).toEqual(['session_expired']);
  });

  it('does not refresh for unauthenticated calls such as login', async () => {
    const { client, fetch } = setup(() => problem(401, 'INVALID_CREDENTIALS'));
    await expect(client.post('/auth/login', {}, { auth: false })).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(auth(fetch.mock.calls[0]![1]!)).toBeNull();
  });

  it('signals MFA enrolment on 403 MFA_ENROLMENT_REQUIRED', async () => {
    const { client } = setup(() => problem(403, 'MFA_ENROLMENT_REQUIRED'));
    const events: string[] = [];
    client.subscribe((e) => events.push(e));
    await expect(client.get('/admin/users')).rejects.toMatchObject({ code: 'MFA_ENROLMENT_REQUIRED' });
    expect(events).toEqual(['mfa_enrolment_required']);
  });
});
