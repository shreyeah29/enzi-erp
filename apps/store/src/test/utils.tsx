import { createMemoryHistory } from '@tanstack/react-router';
import { render } from '@testing-library/react';
import { vi } from 'vitest';
import { ApiClient } from '../api/client.js';
import { MemoryTokenStore } from '../api/tokens.js';
import { App } from '../App.js';
import { type DeviceConfig, deviceToken, saveDevice } from '../device/deviceStore.js';
import { createQueryClient } from '../queryClient.js';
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
  headers: Headers;
}
type Handler = (req: Call) => Response | Promise<Response>;

/**
 * Route-table fetch mock: keys are "METHOD /path" (path after /api/v1, without the query string); `:x` matches one
 * segment. Unmatched calls return 404 problems. Every call is recorded. A handler may throw to simulate a dropped
 * connection (fetch rejects with a TypeError).
 */
export function mockApi(routes: Record<string, Handler | Response | object | null>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.replace(/^.*\/api\/v1/, '').split('?')[0]!;
    let body: unknown = init?.body;
    if (typeof body === 'string') body = JSON.parse(body);
    const headers = new Headers(init?.headers);
    const call = { method, path, url, body, headers };
    calls.push(call);
    const key = `${method} ${path}`;
    const h = key in routes ? routes[key] : Object.entries(routes).find(([k]) => matches(k, key))?.[1];
    if (h === undefined) return problem(404, 'ROUTE_NOT_FOUND');
    if (typeof h === 'function') return (h as Handler)(call);
    if (h instanceof Response) return h.clone();
    return json(h);
  });
  vi.stubGlobal('fetch', fn);
  return { fn, calls };
}

function matches(pattern: string, key: string) {
  if (!pattern.includes(':')) return false;
  const re = new RegExp(`^${pattern.replace(/:[a-zA-Z]+/g, '[^/]+')}$`);
  return re.test(key);
}

export const LOC = '00000000-0000-0000-0000-00000000aaaa';
export const REG = '00000000-0000-0000-0000-00000000bbbb';
export const SES = '00000000-0000-0000-0000-00000000cccc';
export const SALE = '00000000-0000-0000-0000-00000000dddd';

export const ME = {
  id: '00000000-0000-0000-0000-000000000001',
  email: 'asha@enzi.test',
  displayName: 'Asha Staff',
  userType: 'staff',
  mfaRequired: false,
  mfaEnrolled: false,
  roles: [{ role: 'STORE_STAFF', scopeType: 'location', scopeId: LOC, scopeCode: 'MUM01' }],
  permissions: [
    'pos.register.view',
    'pos.session.view',
    'pos.session.open',
    'pos.session.close',
    'pos.sale.view',
    'pos.sale.create',
    'pos.receipt.reprint',
    'pos.return.create',
    'inv.stock.group_enquiry',
    'rpl.similar.view',
    'crm.customer.view',
    'crm.customer.create',
    'crm.member.view',
    'crm.member.enrol',
    'crm.points.redeem',
    'hr.self.use',
  ] as string[],
};

export const TOKENS = {
  accessToken: 'access-1',
  expiresIn: 900,
  mfaEnrolmentRequired: false,
};

export const TILL: DeviceConfig = {
  mode: 'till',
  locationId: LOC,
  locationLabel: 'MUM01',
  registerId: REG,
  registerCode: 'R1',
  deviceToken: 'device-token-abcdefghijklmnop',
};

export const SESSION = {
  id: SES,
  sessionNo: 'SES-0000412',
  registerId: REG,
  locationId: LOC,
  businessDate: '2026-12-04',
  openingFloat: '2000.00',
  status: 'open',
  countsSubmittedAt: null,
};

/** A sale view as `GET /store/pos/sales/:id` returns it. */
export function saleView(over: Record<string, unknown> = {}) {
  return {
    id: SALE,
    saleNo: 'S-000101',
    sessionId: SES,
    registerId: REG,
    locationId: LOC,
    saleType: 'sale',
    originalSaleId: null,
    customerId: null,
    isMemberPriced: false,
    grossAmount: '0.00',
    taxAmount: '0.00',
    roundingAmount: '0.00',
    netAmount: '0.00',
    returnCreditAmount: '0.00',
    payableAmount: '0.00',
    refundAmount: '0.00',
    amountDue: '0.00',
    invoiceNo: null,
    creditNoteNo: null,
    status: 'cart',
    completedAt: null,
    lines: [] as unknown[],
    payments: [] as unknown[],
    ...over,
  };
}

export const TEE_LINE = {
  id: '00000000-0000-0000-0000-0000000000e1',
  lineNo: 1,
  skuId: '00000000-0000-0000-0000-0000000000f1',
  qty: 1,
  unitPrice: '2499.00',
  mrp: '2499.00',
  taxRatePct: '12',
  taxAmount: '267.75',
  lineNet: '2499.00',
  returnOfSaleLineId: null,
  inspectionOutcome: null,
  skuCode: 'FLEX-TEE-OLV-M',
  styleName: 'Flex Tee',
  colourName: 'Olive',
  sizeCode: 'M',
  barcode: '8901234567890',
};

export const RECEIPT = {
  title: 'TAX INVOICE',
  duplicate: false,
  cancelled: false,
  seller: {
    legalName: 'ENZI Retail Pvt Ltd',
    gstin: '27ABCDE1234F1Z5',
    stateCode: '27',
    store: 'Mumbai',
    storeCode: 'MUM01',
    city: 'Mumbai',
  },
  invoiceNo: 'MUM/0001',
  creditNoteNo: null,
  originalInvoiceNo: null,
  saleNo: 'S-000101',
  date: '2026-12-04T10:00:00.000Z',
  placeOfSupply: '27',
  customer: null,
  lines: [
    {
      skuCode: 'FLEX-TEE-OLV-M',
      description: 'Flex Tee / Olive / M',
      hsnCode: '6109',
      qty: 1,
      unitPrice: '2499.00',
      taxRatePct: '12',
      taxableAmount: '2231.25',
      cgst: '133.88',
      sgst: '133.87',
      lineNet: '2499.00',
      returned: false,
      inspectionOutcome: null,
    },
  ],
  totals: {
    gross: '2499.00',
    taxable: '2231.25',
    cgst: '133.88',
    sgst: '133.87',
    rounding: '1.00',
    net: '2500.00',
    payable: '2500.00',
    refundToStoreCredit: '0.00',
  },
  tenders: [
    {
      tenderType: 'cash',
      amount: '2500.00',
      tendered: '3000.00',
      change: '500.00',
      reference: null,
      cardLast4: null,
      points: null,
    },
  ],
  member: null,
};

/** Routes every signed-in till screen needs: session resume, me, health and the current session. */
export function baseRoutes(session: object | null = SESSION) {
  return {
    'POST /auth/refresh': TOKENS,
    'GET /auth/me': ME,
    'GET /health': { status: 'ok' },
    [`GET /store/pos/registers/${REG}/sessions/current`]: () => json(session),
  } as Record<string, Handler | Response | object | null>;
}

/**
 * Without a session the browser has no refresh cookie to send, so the API answers `/auth/refresh` with 401. Tests
 * that start signed out use this fetch, so a mocked `POST /auth/refresh` route does not sign them in.
 */
export const noSessionCookieFetch: typeof fetch = (input, init) =>
  String(input).endsWith('/auth/refresh')
    ? Promise.resolve(problem(401, 'TOKEN_INVALID'))
    : globalThis.fetch(input, init);

/**
 * Render the whole app at `path`, signed in (session resume: the browser holds a refresh cookie) unless
 * `signedIn: false`, on an enrolled till unless `device: null` is given.
 */
export function renderApp(
  path = '/',
  opts: { signedIn?: boolean; device?: DeviceConfig | null; pingIntervalMs?: number } = {},
) {
  const device = opts.device === undefined ? TILL : opts.device;
  if (device) saveDevice(device);
  const tokens = new MemoryTokenStore();
  const client = new ApiClient({
    tokens,
    retryDelayMs: 0,
    deviceToken,
    ...(opts.signedIn === false ? { fetch: noSessionCookieFetch } : {}),
  });
  const queryClient = createQueryClient();
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  const utils = render(
    <App
      client={client}
      queryClient={queryClient}
      router={router}
      pingIntervalMs={opts.pingIntervalMs ?? 60_000}
      mantineEnv="test"
    />,
  );
  return { ...utils, client, tokens, router, queryClient };
}

/** Make the browser report offline (or online again). */
export function setBrowserOnline(online: boolean) {
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => online });
}
