import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  baseRoutes,
  type Call,
  json,
  mockApi,
  problem,
  RECEIPT,
  REG,
  renderApp,
  SALE,
  saleView,
  SES,
  setBrowserOnline,
  TEE_LINE,
  TILL,
} from '../../test/utils.js';

const WITH_LINE = {
  lines: [TEE_LINE],
  grossAmount: '2499.00',
  taxAmount: '267.75',
  netAmount: '2499.00',
  payableAmount: '2499.00',
  amountDue: '2499.00',
};
const CASH = {
  id: '00000000-0000-0000-0000-0000000000c1',
  tenderType: 'cash',
  amount: '2500.00',
  tenderedAmount: '3000.00',
  changeAmount: '500.00',
  terminalTxnRef: null,
  cardLast4: null,
  points: null,
  status: 'approved',
};
const TENDERED = {
  ...WITH_LINE,
  roundingAmount: '1.00',
  netAmount: '2500.00',
  payableAmount: '2500.00',
  amountDue: '0.00',
  payments: [CASH],
};
const COMPLETED = {
  ...saleView({ ...TENDERED, status: 'completed', invoiceNo: 'MUM/0001' }),
  receipt: RECEIPT,
};

/** The till already holds a fully tendered cart (as after a refresh). */
function tenderedCart() {
  localStorage.setItem(`enzi.store.sale.${REG}`, JSON.stringify({ saleId: SALE }));
}

const PRICE_KEYS =
  /(discount|markdown|override|price|amountoff|percentoff|pctoff|rebate|coupon|promo|manualamount|lineamount|linenet|unitamount)/i;
function keysDeep(v: unknown): string[] {
  if (Array.isArray(v)) return v.flatMap(keysDeep);
  if (!v || typeof v !== 'object') return [];
  return Object.entries(v).flatMap(([k, x]) => [k, ...keysDeep(x)]);
}

describe('POS sell screen (UI-16)', () => {
  it('sells: scan, cash with change, complete with device token and Idempotency-Key, receipt', async () => {
    const user = userEvent.setup();
    let current = saleView();
    const { calls } = mockApi({
      ...baseRoutes(),
      'POST /store/pos/sales': () => json((current = saleView()), 201),
      'GET /store/pos/sales/:id': () => json(current),
      'POST /store/pos/sales/:id/lines': () => json((current = saleView(WITH_LINE))),
      'POST /store/pos/sales/:id/payments': () => json((current = saleView(TENDERED))),
      'POST /store/pos/sales/:id/complete': () => json(COMPLETED),
    });
    renderApp('/sell');

    const scan = await screen.findByRole('textbox', { name: 'Scan or enter barcode' });
    await user.type(scan, '8901234567890{Enter}');
    const lines = await screen.findByRole('table', { name: 'Cart lines' });
    expect(within(lines).getByText('Flex Tee Olive')).toBeTruthy();
    expect(within(lines).getAllByText('₹2,499.00').length).toBeGreaterThan(0);

    await user.type(screen.getByRole('textbox', { name: 'Cash tendered (₹)' }), '3000');
    await user.click(screen.getByRole('button', { name: 'Take cash' }));
    expect(await screen.findByText('Change due ₹500.00')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'COMPLETE' }));
    expect(await screen.findByText('Invoice MUM/0001')).toBeTruthy();
    expect(screen.getByLabelText('Receipt').textContent).toContain('GSTIN 27ABCDE1234F1Z5');

    const cart = calls.find((c) => c.method === 'POST' && c.path === '/store/pos/sales')!;
    expect(cart.body).toEqual({ sessionId: SES });
    const line = calls.find((c) => c.path.endsWith('/lines'))!;
    expect(line.body).toEqual({ barcode: '8901234567890', qty: 1 });
    const pay = calls.find((c) => c.path.endsWith('/payments'))!;
    expect(pay.body).toEqual({ tenderType: 'cash', tendered: '3000.00' });
    const done = calls.find((c) => c.path.endsWith('/complete'))!;
    expect(done.headers.get('X-Device-Token')).toBe(TILL.deviceToken);
    expect(done.headers.get('Idempotency-Key')).toMatch(/^[\w-]{8,100}$/);
    expect(done.body).toMatchObject({ receiptChannel: 'print' });
    expect(Date.parse((done.body as { clientTimestamp: string }).clientTimestamp)).not.toBeNaN();
    // Every store POST carries an Idempotency-Key (the API requires one).
    for (const c of calls.filter((x) => x.method === 'POST' && x.path.startsWith('/store/')))
      expect(c.headers.get('Idempotency-Key')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'New sale' }));
    expect(await screen.findByText('Scan the first item to start a sale.')).toBeTruthy();
    expect(localStorage.getItem(`enzi.store.sale.${REG}`)).toBeNull();
  });

  it('AC-27: has no discount or price-override control, and sends no price field', async () => {
    const user = userEvent.setup();
    let current = saleView();
    const { calls } = mockApi({
      ...baseRoutes(),
      'POST /store/pos/sales': () => json((current = saleView()), 201),
      'GET /store/pos/sales/:id': () => json(current),
      'POST /store/pos/sales/:id/lines': () => json((current = saleView(WITH_LINE))),
    });
    renderApp('/sell');
    await user.type(
      await screen.findByRole('textbox', { name: 'Scan or enter barcode' }),
      '8901234567890{Enter}',
    );
    await screen.findByRole('table', { name: 'Cart lines' });

    expect(screen.queryAllByLabelText(/discount|override|price|markdown|coupon|promo/i)).toHaveLength(0);
    expect(
      screen.queryAllByRole('button', { name: /discount|override|price|markdown|coupon|promo/i }),
    ).toHaveLength(0);
    expect(document.body.textContent).not.toMatch(/discount|override|coupon|promo/i);
    // The price cell is plain text, never an input.
    const lines = screen.getByRole('table', { name: 'Cart lines' });
    expect(within(lines).queryAllByRole('textbox')).toHaveLength(0);
    expect(within(lines).queryAllByRole('spinbutton')).toHaveLength(0);
    for (const c of calls.filter((x: Call) => x.method !== 'GET'))
      expect(keysDeep(c.body).filter((k) => PRICE_KEYS.test(k))).toEqual([]);
  });

  it('AC-28: offline (navigator.onLine false) blocks completion and shows "waiting for connection"', async () => {
    tenderedCart();
    setBrowserOnline(false);
    const { calls } = mockApi({
      ...baseRoutes(),
      'GET /store/pos/sales/:id': saleView(TENDERED),
      'POST /store/pos/sales/:id/complete': () => json(COMPLETED),
    });
    renderApp('/sell');

    const complete = await screen.findByRole('button', { name: 'COMPLETE' });
    expect(complete).toHaveProperty('disabled', true);
    expect(screen.getAllByText(/Waiting for connection, sale not completed/).length).toBeGreaterThan(0);
    expect(screen.getByText('Offline')).toBeTruthy();

    // Back online: the health ping succeeds and COMPLETE is enabled again; nothing was queued meanwhile.
    expect(calls.some((c) => c.path.endsWith('/complete'))).toBe(false);
    setBrowserOnline(true);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'COMPLETE' })).toHaveProperty('disabled', false),
    );
    expect(calls.some((c) => c.path.endsWith('/complete'))).toBe(false);
  });

  it('AC-28: a failed health ping blocks completion', async () => {
    tenderedCart();
    mockApi({
      ...baseRoutes(),
      'GET /health': problem(503, 'HTTP_503'),
      'GET /store/pos/sales/:id': saleView(TENDERED),
    });
    renderApp('/sell');
    const complete = await screen.findByRole('button', { name: 'COMPLETE' });
    await waitFor(() => expect(complete).toHaveProperty('disabled', true));
    expect(screen.getAllByText(/Waiting for connection/).length).toBeGreaterThan(0);
  });

  it('retries a completion whose response was lost with the same Idempotency-Key and body', async () => {
    const user = userEvent.setup();
    tenderedCart();
    let attempts = 0;
    const { calls } = mockApi({
      ...baseRoutes(),
      'GET /store/pos/sales/:id': saleView(TENDERED),
      'POST /store/pos/sales/:id/complete': () => {
        attempts += 1;
        // The first press: the connection drops (the client's own network retries fail too).
        if (attempts <= 3) throw new TypeError('Failed to fetch');
        return json(COMPLETED);
      },
    });
    renderApp('/sell');

    await user.click(await screen.findByRole('button', { name: 'COMPLETE' }));
    expect(await screen.findByText(/Press Complete again/)).toBeTruthy();
    const pending = JSON.parse(localStorage.getItem(`enzi.store.sale.${REG}`)!) as {
      pendingCompletion: { key: string };
    };
    expect(pending.pendingCompletion.key).toBeTruthy();

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'COMPLETE' })).toHaveProperty('disabled', false),
    );
    await user.click(screen.getByRole('button', { name: 'COMPLETE' }));
    expect(await screen.findByText('Invoice MUM/0001')).toBeTruthy();

    const completes = calls.filter((c) => c.path.endsWith('/complete'));
    expect(completes).toHaveLength(4);
    const keys = new Set(completes.map((c) => c.headers.get('Idempotency-Key')));
    expect(keys.size).toBe(1);
    expect([...keys][0]).toBe(pending.pendingCompletion.key);
    const stamps = new Set(completes.map((c) => (c.body as { clientTimestamp: string }).clientTimestamp));
    expect(stamps.size).toBe(1);
  });

  it('starts a fresh key after the API refuses a stale completion (POS_OFFLINE_SALE_REJECTED)', async () => {
    const user = userEvent.setup();
    tenderedCart();
    let n = 0;
    const { calls } = mockApi({
      ...baseRoutes(),
      'GET /store/pos/sales/:id': saleView(TENDERED),
      'POST /store/pos/sales/:id/complete': () =>
        ++n === 1
          ? problem(422, 'POS_OFFLINE_SALE_REJECTED', 'Sales cannot be completed offline')
          : json(COMPLETED),
    });
    renderApp('/sell');
    await user.click(await screen.findByRole('button', { name: 'COMPLETE' }));
    expect(await screen.findByText(/POS_OFFLINE_SALE_REJECTED/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'COMPLETE' }));
    await screen.findByText('Invoice MUM/0001');
    const [a, b] = calls.filter((c) => c.path.endsWith('/complete'));
    expect(a!.headers.get('Idempotency-Key')).not.toBe(b!.headers.get('Idempotency-Key'));
  });
});

describe('Hold and recall a cart', () => {
  it('holds the current cart, starts a new one and recalls the held cart', async () => {
    const user = userEvent.setup();
    let held: object[] = [];
    let current = saleView(WITH_LINE);
    const { calls } = mockApi({
      ...baseRoutes(),
      'GET /store/pos/sales/:id': () => json(current),
      'POST /store/pos/sales/:id/hold': () => {
        held = [
          {
            id: SALE,
            saleNo: 'S-000101',
            heldAt: '2026-12-04T10:00:00Z',
            holdNote: null,
            grossAmount: '2499.00',
            customerId: null,
            heldByName: 'Asha Staff',
            lineCount: 1,
            itemCount: 1,
          },
        ];
        return json((current = saleView({ ...WITH_LINE, heldAt: '2026-12-04T10:00:00Z' })));
      },
      [`GET /store/pos/sessions/${SES}/held-sales`]: () => json(held),
      'POST /store/pos/sales/:id/recall': () => {
        held = [];
        return json((current = saleView(WITH_LINE)));
      },
    });
    tenderedCart();
    renderApp('/sell');
    await screen.findByRole('table', { name: 'Cart lines' });
    await user.click(screen.getByRole('button', { name: 'Hold cart' }));
    expect(await screen.findByText('Scan the first item to start a sale.')).toBeTruthy();
    const region = await screen.findByRole('region', { name: 'Held carts' });
    expect(within(region).getByText(/S-000101 · 1 item/)).toBeTruthy();

    await user.click(within(region).getByRole('button', { name: 'Recall S-000101' }));
    await screen.findByRole('table', { name: 'Cart lines' });
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Held carts' })).toBeNull());
    expect(
      calls.filter((c) => c.method === 'POST' && c.path.startsWith('/store/')).map((c) => c.path),
    ).toEqual([`/store/pos/sales/${SALE}/hold`, `/store/pos/sales/${SALE}/recall`]);
  });
});
