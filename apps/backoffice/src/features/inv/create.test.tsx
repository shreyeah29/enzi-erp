import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { json, ME, mockApi, renderApp, TOKENS } from '../../test/utils.js';

const std = { createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', rowVersion: 1 };

function session(permissions: string[], routes: Record<string, unknown>) {
  return mockApi({
    'POST /auth/refresh': TOKENS,
    'GET /auth/me': { ...ME, permissions },
    ...(routes as Record<string, object>),
  });
}

const LOCATIONS = [
  { ...std, id: 'wh1', code: 'BLR-WH', name: 'Bengaluru warehouse', type: 'warehouse' },
  { ...std, id: 'st1', code: 'BLR-ST1', name: 'Indiranagar store', type: 'store' },
];
const SKU = {
  id: 'k1',
  skuCode: 'LEG-001-BLK-S',
  status: 'active',
  styleId: 's1',
  styleCode: 'LEG-001',
  styleName: 'Studio legging',
  colourCode: 'BLK',
  colourName: 'Black',
  sizeCode: 'S',
  barcode: '8900000000017',
};

async function pick(user: ReturnType<typeof userEvent.setup>, label: RegExp, option: RegExp) {
  const box = screen.getByRole('combobox', { name: label });
  await user.click(box);
  const list = await waitFor(() => document.getElementById(box.getAttribute('aria-controls') ?? '')!);
  await user.click(await within(list).findByRole('option', { name: option, hidden: true }));
}

describe('INV transfer creation', () => {
  it('hides New transfer without inv.transfer.create', async () => {
    session(['inv.transfer.view'], { 'GET /admin/inv/transfers': [] });
    renderApp('/inventory/transfers', { signedIn: true });
    await screen.findByRole('heading', { name: 'Transfers' });
    expect(screen.queryByRole('button', { name: 'New transfer' })).toBeNull();
  });

  it('creates a draft transfer from scanned SKUs and opens it', async () => {
    const user = userEvent.setup();
    const { calls } = session(
      ['inv.transfer.view', 'inv.transfer.create', 'org.location.view', 'pim.style.view'],
      {
        'GET /admin/inv/transfers': [],
        'GET /admin/locations': LOCATIONS,
        'GET /admin/pim/barcodes/:value': SKU,
        'POST /admin/inv/transfers': () =>
          json({ ...std, id: 't9', transferNo: 'TRF-000009', lines: [] }, 201),
        'GET /admin/inv/transfers/:id': () => new Promise<Response>(() => {}), // the test only checks the navigation
      },
    );
    renderApp('/inventory/transfers', { signedIn: true });
    await user.click(await screen.findByRole('button', { name: 'New transfer' }));
    await screen.findByRole('heading', { name: 'New transfer' });

    await pick(user, /^From/, /BLR-WH/);
    await pick(user, /^To/, /BLR-ST1/);
    await user.type(screen.getByRole('textbox', { name: 'Barcode' }), '8900000000017{Enter}');
    const qty = await screen.findByRole('textbox', { name: 'Quantity LEG-001-BLK-S' });
    // The same barcode again adds one.
    await user.type(screen.getByRole('textbox', { name: 'Barcode' }), '8900000000017{Enter}');
    await waitFor(() => expect((qty as HTMLInputElement).value).toBe('2'));
    await user.clear(qty);
    await user.type(qty, '12');
    await user.click(screen.getByRole('button', { name: 'Create draft transfer' }));

    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.method === 'POST' && c.path === '/admin/inv/transfers');
    expect(post?.body).toEqual({
      fromLocationId: 'wh1',
      toLocationId: 'st1',
      transferType: 'replenishment',
      lines: [{ skuId: 'k1', qty: 12 }],
    });
    await waitFor(() => expect(calls.some((c) => c.path === '/admin/inv/transfers/t9')).toBe(true));
  });

  it('reports an unknown barcode', async () => {
    const user = userEvent.setup();
    session(['inv.transfer.view', 'inv.transfer.create', 'org.location.view', 'pim.style.view'], {
      'GET /admin/locations': LOCATIONS,
    });
    renderApp('/inventory/transfers/new', { signedIn: true });
    await screen.findByRole('heading', { name: 'New transfer' });
    await user.type(screen.getByRole('textbox', { name: 'Barcode' }), '123{Enter}');
    await screen.findByText('No SKU has barcode 123.');
    expect(screen.getByRole('button', { name: 'Create draft transfer' })).toHaveProperty('disabled', true);
  });
});

describe('INV adjustment request', () => {
  it('hides Request adjustment without inv.adjustment.request', async () => {
    session(['inv.adjustment.view'], { 'GET /admin/inv/adjustments': [] });
    renderApp('/inventory/adjustments', { signedIn: true });
    await screen.findByRole('heading', { name: 'Stock adjustments' });
    expect(screen.queryByRole('button', { name: 'Request adjustment' })).toBeNull();
  });

  it('sends a signed adjustment for approval and opens it', async () => {
    const user = userEvent.setup();
    const { calls } = session(
      ['inv.adjustment.view', 'inv.adjustment.request', 'org.location.view', 'pim.style.view'],
      {
        'GET /admin/inv/adjustments': [],
        'GET /admin/locations': LOCATIONS,
        'GET /admin/reason-codes': [
          {
            ...std,
            id: 'r1',
            domain: 'adjustment',
            code: 'DAMAGE',
            description: 'Damaged in store',
            status: 'active',
          },
        ],
        'GET /admin/pim/barcodes/:value': SKU,
        'POST /admin/inv/adjustments': () =>
          json({ ...std, id: 'a9', adjustmentNo: 'ADJ-000009', lines: [], allowedActions: [] }, 201),
        'GET /admin/inv/adjustments/:id': () => new Promise<Response>(() => {}), // the test only checks the navigation
      },
    );
    renderApp('/inventory/adjustments', { signedIn: true });
    await user.click(await screen.findByRole('button', { name: 'Request adjustment' }));
    await screen.findByRole('heading', { name: 'Request stock adjustment' });

    await pick(user, /^Location/, /BLR-ST1/);
    await pick(user, /^Reason/, /DAMAGE/);
    await user.type(screen.getByRole('textbox', { name: 'Barcode' }), '8900000000017{Enter}');
    const delta = await screen.findByRole('textbox', { name: 'Quantity change LEG-001-BLK-S' });
    const send = screen.getByRole('button', { name: 'Send for approval' });
    expect(send).toHaveProperty('disabled', true);
    await user.type(delta, '-3');
    await pick(user, /^Stock status LEG-001-BLK-S/, /^Damaged/);
    await user.type(screen.getByRole('textbox', { name: 'Line note LEG-001-BLK-S' }), 'Torn seam');
    await user.click(send);

    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.method === 'POST' && c.path === '/admin/inv/adjustments');
    expect(post?.body).toEqual({
      locationId: 'st1',
      reasonCode: 'DAMAGE',
      lines: [{ skuId: 'k1', stockStatus: 'damaged', qtyDelta: '-3', note: 'Torn seam' }],
    });
    await waitFor(() => expect(calls.some((c) => c.path === '/admin/inv/adjustments/a9')).toBe(true));
  });
});
