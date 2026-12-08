import { MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory } from '@tanstack/react-router';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { vi } from 'vitest';
import { ApiProvider } from '../api/ApiProvider.js';
import { ApiClient } from '../api/client.js';
import { MemoryTokenStore } from '../api/tokens.js';
import { App, theme } from '../App.js';
import { createQueryClient } from '../queryClient.js';
import { createAppRouter } from '../router.js';

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export const problem = (status: number, code: string, title = code) =>
  new Response(JSON.stringify({ type: 'about:blank', title, status, code }), {
    status,
    headers: { 'Content-Type': 'application/problem+json' },
  });

type Handler = (req: {
  method: string;
  path: string;
  body: unknown;
  headers: Headers;
}) => Response | Promise<Response>;

/**
 * Route-table fetch mock: keys are "METHOD /path" (path after /api/v1, without the query string). Unmatched calls
 * return 404 problems. Every call is recorded.
 */
export function mockApi(routes: Record<string, Handler | Response | object>) {
  const calls: { method: string; path: string; url: string; body: unknown; headers: Headers }[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.replace(/^.*\/api\/v1/, '').split('?')[0]!;
    let body: unknown = init?.body;
    if (typeof body === 'string') body = JSON.parse(body);
    const headers = new Headers(init?.headers);
    calls.push({ method, path, url, body, headers });
    const key = `${method} ${path}`;
    const h = routes[key] ?? Object.entries(routes).find(([k]) => matches(k, key))?.[1];
    if (h === undefined) return problem(404, 'ROUTE_NOT_FOUND');
    if (typeof h === 'function') return (h as Handler)({ method, path, body, headers });
    if (h instanceof Response) return h.clone();
    return json(h);
  });
  vi.stubGlobal('fetch', fn);
  return { fn, calls };
}

/** "GET /admin/approvals/:id" matches "GET /admin/approvals/123". */
function matches(pattern: string, key: string) {
  if (!pattern.includes(':')) return false;
  const re = new RegExp(`^${pattern.replace(/:[a-zA-Z]+/g, '[^/]+')}$`);
  return re.test(key);
}

export const ME = {
  id: '00000000-0000-0000-0000-000000000001',
  email: 'qc@enzi.test',
  displayName: 'Quinn Inspector',
  userType: 'staff',
  mfaRequired: true,
  mfaEnrolled: true,
  roles: [{ role: 'QC_INSPECTOR', scopeType: 'global', scopeId: null, scopeCode: null }],
  permissions: ['qa.inspection.perform', 'hr.self.use', 'doc.file.upload'] as string[],
};

export const TOKENS = {
  accessToken: 'access-1',
  expiresIn: 900,
  mfaEnrolmentRequired: false,
};

/**
 * Without a session the browser has no refresh cookie to send, so the API answers `/auth/refresh` with 401. Tests
 * that start signed out use this fetch, so a mocked `POST /auth/refresh` route does not sign them in.
 */
export const noSessionCookieFetch: typeof fetch = (input, init) =>
  String(input).endsWith('/auth/refresh')
    ? Promise.resolve(problem(401, 'TOKEN_INVALID'))
    : globalThis.fetch(input, init);

/**
 * Render the whole app at `path`. `signedIn`: the browser holds a refresh cookie, so the app resumes the session
 * through the mocked `POST /auth/refresh`; otherwise it starts signed out.
 */
export function renderApp(path = '/', opts: { signedIn?: boolean } = {}) {
  const tokens = new MemoryTokenStore();
  const client = new ApiClient({
    tokens,
    retryDelayMs: 0,
    ...(opts.signedIn ? {} : { fetch: noSessionCookieFetch }),
  });
  const queryClient = createQueryClient();
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  const utils = render(<App client={client} queryClient={queryClient} router={router} />);
  return { ...utils, client, tokens, router, queryClient };
}

/** Render a component with Mantine, React Query and an API client (no router, no auth). */
export function renderWithProviders(
  ui: ReactNode,
  client = new ApiClient({ tokens: new MemoryTokenStore('t') }),
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MantineProvider theme={theme}>
      <Notifications />
      <QueryClientProvider client={queryClient}>
        <ApiProvider client={client}>{ui}</ApiProvider>
      </QueryClientProvider>
    </MantineProvider>,
  );
}
