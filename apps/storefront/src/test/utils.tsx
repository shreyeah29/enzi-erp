import { createMemoryHistory } from '@tanstack/react-router';
import { render } from '@testing-library/react';
import { vi } from 'vitest';
import { App, createQueryClient } from '../App.js';
import { CommerceClient, MemoryTokenStore } from '../api/client.js';
import type { Colourway, Order, OrderLine, SizeOption, StyleView } from '../api/types.js';
import { createAppRouter } from '../router.js';

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export const problem = (status: number, code: string, title = code) =>
  new Response(JSON.stringify({ type: 'about:blank', title, status, code }), {
    status,
    headers: { 'Content-Type': 'application/problem+json' },
  });

export interface Call {
  method: string;
  path: string;
  url: string;
  body: unknown;
  headers: Record<string, string>;
}
type Handler = (c: Call) => Response | object;

/**
 * Route-table fetch mock: keys are "METHOD /path" with the path after `/api/v1/commerce` and no query string.
 * Values are a response body, a Response, or a function of the call. Unmatched calls return 404 problems.
 */
export function mockApi(routes: Record<string, Handler | Response | object>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.replace(/^.*\/api\/v1\/commerce/, '').split('?')[0]!;
    const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
    const call = { method, path, url, body, headers: (init?.headers ?? {}) as Record<string, string> };
    calls.push(call);
    const r = routes[`${method} ${path}`];
    if (r === undefined) return problem(404, 'NOT_FOUND', `No mock for ${method} ${path}`);
    const v = typeof r === 'function' ? (r as Handler)(call) : r;
    return v instanceof Response ? v.clone() : json(v);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

/** The customer token of the next `renderApp` (set by `signInAs`); in memory, like the app's own store. */
let pendingToken: string | null = null;

export function renderApp(path: string, f: typeof fetch) {
  const tokens = new MemoryTokenStore();
  if (pendingToken) tokens.set(pendingToken, 3600);
  pendingToken = null;
  const client = new CommerceClient({ tokens, fetch: f });
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  const utils = render(<App client={client} queryClient={createQueryClient()} router={router} />);
  return { ...utils, router, client };
}

/** Start the next `renderApp` signed in with this customer token. */
export function signInAs(token = 'customer-token') {
  pendingToken = token;
}

// ---------- fixtures ----------
export const size = (p: Partial<SizeOption> & { sizeCode: string }): SizeOption => ({
  skuId: `sku-${p.sizeCode}`,
  skuCode: `ENZ-M-TEE-014-BLK-${p.sizeCode}`,
  styleColourId: 'sc-blk',
  price: '1499.00',
  mrp: '1799.00',
  priceList: 'RETAIL',
  available: 5,
  inStock: true,
  ...p,
});

export function style(colourways: Partial<Colourway>[] = []): StyleView {
  return {
    styleCode: 'ENZ-M-TEE-014',
    name: 'Everyday Tee',
    description: 'A soft, quick-dry tee.',
    gender: 'men',
    category: 'TEE',
    comfortTech: [{ code: 'DRY', name: 'QuickDry' }],
    memberPriced: false,
    colourways: colourways.map((c, i) => ({
      styleColourId: `sc-${i}`,
      code: `ENZ-M-TEE-014-C${i}`,
      colourCode: `C${i}`,
      colourName: 'Black',
      sizes: [],
      ...c,
    })),
  };
}

export const line = (p: Partial<OrderLine> & { status: OrderLine['status'] }): OrderLine => {
  const changeable = ['confirmed', 'allocated', 'picked'].includes(p.status);
  return {
    id: `11111111-1111-4111-8111-11111111111${p.lineNo ?? 1}`,
    lineNo: 1,
    skuId: 'sku-m',
    skuCode: 'ENZ-M-TEE-014-BLK-M',
    styleColourId: 'sc-blk',
    qty: 1,
    unitPrice: '1499.0000',
    lineTotal: '1499.00',
    canCancel: changeable,
    canChangeSize: changeable,
    ...p,
  };
};

export const order = (lines: OrderLine[], p: Partial<Order> = {}): Order => ({
  id: 'o1',
  orderNo: 'ENZ-00000001',
  status: 'confirmed',
  paymentStatus: 'paid',
  itemsTotal: '1499.0000',
  shippingCharge: '0.0000',
  orderTotal: '1499.0000',
  placedAt: '2026-12-01T10:00:00Z',
  shipToName: 'Asha Rao',
  shipToLine1: '12 MG Road',
  shipToLine2: null,
  shipToCity: 'Bengaluru',
  shipToPostalCode: '560001',
  lines,
  fulfilments: [],
  cancellations: [],
  ...p,
});
