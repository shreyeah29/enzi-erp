import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { baseRoutes, json, LOC, ME, mockApi, problem, renderApp } from '../../test/utils.js';

const TRF = '00000000-0000-0000-0000-0000000000a7';
const transfer = {
  id: TRF,
  transferNo: 'TRF-000042',
  fromLocationId: '00000000-0000-0000-0000-00000000ffff',
  toLocationId: LOC,
  transferType: 'replenishment',
  status: 'dispatched',
  dispatchedAt: '2026-12-03T10:00:00Z',
};
const line = (n: number, barcode: string, qty: number) => ({
  id: `00000000-0000-0000-0000-0000000001${n}0`,
  lineNo: n,
  skuId: `00000000-0000-0000-0000-0000000002${n}0`,
  skuCode: `FLEX-TEE-${n}`,
  styleName: 'Flex Tee',
  colourName: 'Olive',
  sizeCode: n === 1 ? 'M' : 'L',
  barcode,
  qtyRequested: qty,
  qtyDispatched: qty,
  qtyReceived: null,
  qtyVariance: null,
});
const detail = { ...transfer, lines: [line(1, '8900000000011', 2), line(2, '8900000000028', 1)] };

const withPerms = (extra: string[]) => ({ ...ME, permissions: [...ME.permissions, ...extra] });

describe('Store ops: incoming transfer receipt by scan (AC-31)', () => {
  it('scans units, shows the difference and submits the scanned quantities once', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      ...baseRoutes(),
      'GET /auth/me': withPerms(['inv.transfer.receive', 'inv.transfer.view']),
      'GET /store/transfers/incoming': [transfer],
      [`GET /store/transfers/${TRF}`]: detail,
      [`POST /store/transfers/${TRF}/receive`]: { ...detail, status: 'received_with_variance' },
    });
    renderApp('/transfers');
    await user.click(await screen.findByRole('button', { name: 'Receive TRF-000042' }));
    const scan = await screen.findByRole('textbox', { name: 'Scan each unit' });
    await user.type(scan, '8900000000011{enter}');
    await user.type(scan, '8900000000011{enter}');
    await user.type(scan, '9999{enter}');
    expect((await screen.findByRole('alert')).textContent).toMatch(/9999 is not on TRF-000042/);
    const grid = screen.getByRole('table', { name: 'Transfer lines' });
    const row = within(grid).getByText('FLEX-TEE-1', { exact: false }).closest('tr')!;
    expect(within(row).getAllByRole('cell')[3]!.textContent).toBe('2');

    await user.click(screen.getByRole('button', { name: 'Submit receipt' }));
    const dialog = await screen.findByRole('dialog', { name: 'Submit TRF-000042?' });
    expect(within(dialog).getByText(/FLEX-TEE-2: sent 1, scanned 0/)).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Submit receipt' }));
    expect(await screen.findByText(/Received with differences/)).toBeTruthy();

    const post = calls.find((c) => c.method === 'POST' && c.path === `/store/transfers/${TRF}/receive`)!;
    expect(post.body).toEqual({ scans: [{ barcode: '8900000000011', qty: 2 }] });
    expect(post.headers.get('Idempotency-Key')).toBeTruthy();
    const list = calls.find((c) => c.path === '/store/transfers/incoming')!;
    expect(list.url).toContain(`locationId=${LOC}`);
  });

  it('is hidden without inv.transfer.receive', async () => {
    mockApi({ ...baseRoutes() });
    renderApp('/transfers');
    expect(await screen.findByText('Not available here')).toBeTruthy();
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(within(nav).queryByText('Transfers')).toBeNull();
  });
});

describe('Store ops: adjustment requests (AC-24)', () => {
  it('sends scanned lines with signed quantities and a reason for HO approval', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      ...baseRoutes(),
      'GET /auth/me': withPerms(['inv.adjustment.request', 'inv.adjustment.view']),
      'GET /admin/reason-codes': () => problem(403, 'FORBIDDEN'),
      'GET /store/adjustment-requests': [],
      'POST /store/adjustment-requests': () =>
        json(
          {
            id: 'a1',
            adjustmentNo: 'ADJ-000009',
            locationId: LOC,
            note: 'Torn seam',
            status: 'requested',
            createdAt: '2026-12-04T10:00:00Z',
          },
          201,
        ),
    });
    renderApp('/adjustments');
    const scan = await screen.findByRole('textbox', { name: 'Scan an item' });
    await user.type(scan, '8900000000011{enter}');
    await user.type(scan, '8900000000011{enter}');
    expect(
      (screen.getByRole('textbox', { name: 'Change for 8900000000011' }) as HTMLInputElement).value,
    ).toBe('-2');
    await user.click(screen.getByRole('radio', { name: 'Damaged' }));
    const send = screen.getByRole('button', { name: 'Send for approval' });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole('combobox', { name: 'Reason' }));
    await user.click(await screen.findByRole('option', { name: 'Damaged goods', hidden: true }));
    // DAMAGED needs a note.
    expect((send as HTMLButtonElement).disabled).toBe(true);
    await user.type(screen.getByLabelText(/Note/), 'Torn seam');
    await user.click(send);
    await screen.findByText(/ADJ-000009 sent to head office/);
    const post = calls.find((c) => c.method === 'POST' && c.path === '/store/adjustment-requests')!;
    expect(post.body).toEqual({
      locationId: LOC,
      reasonCode: 'DAMAGED',
      note: 'Torn seam',
      lines: [{ barcode: '8900000000011', qtyDelta: -2, stockStatus: 'damaged' }],
    });
  });
});

describe('Store ops: exceptions list', () => {
  it('lists the open CTL exceptions at this store', async () => {
    const { calls } = mockApi({
      ...baseRoutes(),
      'GET /auth/me': withPerms(['ctl.exception.view']),
      'GET /admin/ctl/exceptions': [
        {
          id: 'e1',
          exceptionType: 'stock_difference',
          title: 'Transfer TRF-000042 received with 1 difference(s) at MUM01',
          severity: 'medium',
          status: 'open',
          deadlineAt: '2026-12-06T10:00:00Z',
          ownerName: 'HO Inventory',
          overdue: true,
          createdAt: '2026-12-03T10:00:00Z',
        },
      ],
    });
    renderApp('/exceptions');
    const list = await screen.findByRole('list', { name: 'Exceptions' });
    expect(within(list).getByText(/TRF-000042 received with 1 difference/)).toBeTruthy();
    expect(within(list).getByText('Overdue')).toBeTruthy();
    await waitFor(() => {
      const c = calls.find((x) => x.path === '/admin/ctl/exceptions')!;
      expect(c.url).toContain(`locationId=${LOC}`);
      expect(c.url).toContain('status=active');
    });
  });
});
