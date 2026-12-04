import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { baseRoutes, json, mockApi, problem, REG, renderApp, SES, SESSION, TILL } from '../../test/utils.js';

const CLOSING = { ...SESSION, status: 'closing', countsSubmittedAt: null, counts: [], completedSales: 3 };
const count = (tenderType: string, expected: string, counted: string) => ({
  tenderType,
  expectedAmount: expected,
  countedAmount: counted,
  difference: (Number(counted) - Number(expected)).toFixed(2),
  denominations: null,
  reasonCode: null,
  note: null,
});
const COUNTED = {
  ...CLOSING,
  countsSubmittedAt: '2026-12-04T20:00:00Z',
  counts: [
    count('cash', '2100.00', '2000.00'),
    count('card', '1000.00', '1000.00'),
    count('upi', '0.00', '0.00'),
    count('store_credit', '0.00', '0.00'),
    count('points', '0.00', '0.00'),
  ],
};

describe('Session (§6.13, UI-17)', () => {
  it('opens a session with the float from the register device', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      ...baseRoutes(null),
      [`POST /store/pos/registers/${REG}/sessions/open`]: () => json(SESSION, 201),
      [`GET /store/pos/sessions/${SES}`]: { ...SESSION, completedSales: 0, counts: [] },
    });
    renderApp('/session');
    await user.type(await screen.findByRole('textbox', { name: /Opening float/ }), '2000');
    await user.click(screen.getByRole('button', { name: 'Open session' }));
    expect(await screen.findByText('Session SES-0000412')).toBeTruthy();
    const open = calls.find((c) => c.path.endsWith('/sessions/open'))!;
    expect(open.body).toEqual({ openingFloat: '2000.00' });
    expect(open.headers.get('X-Device-Token')).toBe(TILL.deviceToken);
    expect(open.headers.get('Idempotency-Key')).toBeTruthy();
  });

  it('AC-29: blind count hides the expected amounts until the count is submitted, then needs a reason', async () => {
    const user = userEvent.setup();
    let state: object = CLOSING;
    const { calls } = mockApi({
      ...baseRoutes(CLOSING),
      [`GET /store/pos/sessions/${SES}`]: () => json(state),
      'GET /admin/reason-codes': problem(403, 'FORBIDDEN'),
      [`POST /store/pos/sessions/${SES}/counts`]: () => json((state = COUNTED)),
      [`POST /store/pos/sessions/${SES}/close`]: () =>
        json({ ...COUNTED, status: 'closed', totalDifference: '-100.00' }),
    });
    renderApp('/session');

    expect(await screen.findByRole('heading', { name: /Blind count/ })).toBeTruthy();
    // Before submit: no expected figures anywhere, and the expected endpoint is never called.
    expect(screen.queryByRole('table', { name: 'Expected and counted per tender' })).toBeNull();
    expect(screen.queryByText('₹2,100.00')).toBeNull();
    expect(calls.some((c) => c.path.endsWith('/expected'))).toBe(false);

    await user.type(screen.getByRole('textbox', { name: '₹500 ×' }), '4');
    await user.type(screen.getByRole('textbox', { name: /Card: terminal batch total/ }), '1000');
    expect(screen.getByText('₹2,000.00')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Submit count' }));

    // After submit: expected, counted and difference per tender.
    const table = await screen.findByRole('table', { name: 'Expected and counted per tender' });
    expect(within(table).getByText('₹2,100.00')).toBeTruthy();
    expect(within(table).getByText('-₹100.00')).toBeTruthy();
    const counts = calls.find((c) => c.path.endsWith('/counts'))!;
    expect(counts.body).toEqual({
      counts: [
        { tenderType: 'cash', countedAmount: '2000.00', denominations: { '500': 4 } },
        { tenderType: 'card', countedAmount: '1000.00' },
        { tenderType: 'upi', countedAmount: '0.00' },
      ],
    });
    expect(calls.some((c) => c.path.endsWith('/expected'))).toBe(false);

    // The cash difference needs a reason (and a note) before the session can close.
    const close = screen.getByRole('button', { name: 'Close session' });
    expect(close).toHaveProperty('disabled', true);
    await user.click(screen.getByRole('combobox', { name: 'Reason for Cash difference' }));
    await user.click(await screen.findByRole('option', { name: 'Cash short', hidden: true }));
    expect(close).toHaveProperty('disabled', true);
    await user.type(screen.getByRole('textbox', { name: 'Note for Cash difference' }), 'Change given twice');
    await waitFor(() => expect(close).toHaveProperty('disabled', false));
    await user.click(close);

    expect(await screen.findByRole('heading', { name: 'Session closed' })).toBeTruthy();
    expect(calls.find((c) => c.path.endsWith('/close'))!.body).toEqual({
      reasons: [{ tenderType: 'cash', reasonCode: 'SHORT', note: 'Change given twice' }],
    });
  });
});
