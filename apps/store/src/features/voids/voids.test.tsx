import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { baseRoutes, json, ME, mockApi, problem, renderApp, SALE, saleView, TILL } from '../../test/utils.js';

const MGR = '00000000-0000-0000-0000-000000000002';
const completed = saleView({ status: 'completed', invoiceNo: 'MUM/0007', netAmount: '2500.00' });

describe('Void with the Store Manager’s approval on the till', () => {
  it('asks for the void, then the manager approves it with their PIN', async () => {
    const user = userEvent.setup();
    let current: Record<string, unknown> = completed;
    let attempts = 0;
    const { calls } = mockApi({
      ...baseRoutes(),
      'GET /auth/me': { ...ME, permissions: [...ME.permissions, 'pos.sale.void'] },
      'GET /store/pos/sales/lookup': [completed],
      'GET /store/pos/sales/:id': () => json(current),
      'POST /store/pos/sales/:id/void': () =>
        json((current = { ...completed, voidApprovalId: 'ar1', voidReason: 'Wrong size' })),
      'GET /auth/pin-login/staff': [
        { userId: ME.id, displayName: 'Asha Staff' },
        { userId: MGR, displayName: 'Ravi Manager' },
      ],
      'POST /store/pos/sales/:id/void/decision': () => {
        attempts += 1;
        if (attempts === 1) return problem(403, 'PIN_INVALID');
        current = { ...completed, status: 'voided' };
        return json({ ...current, approvalStatus: 'approved' });
      },
    });
    renderApp('/voids');
    await user.type(
      await screen.findByRole('textbox', { name: 'Scan or enter the receipt number' }),
      'S-000101{enter}',
    );
    await user.type(await screen.findByLabelText('Reason for the void'), 'Wrong size');
    await user.click(screen.getByRole('button', { name: 'Ask for the void' }));

    expect(await screen.findByText(/Waiting for the Store Manager/)).toBeTruthy();
    await user.click(screen.getByRole('combobox', { name: 'Store Manager' }));
    await user.click(await screen.findByRole('option', { name: 'Ravi Manager', hidden: true }));
    await user.type(screen.getByLabelText('Manager PIN'), '111112');
    await user.click(screen.getByRole('button', { name: 'Approve void' }));
    await waitFor(() =>
      expect(
        screen
          .getAllByRole('alert')
          .map((a) => a.textContent)
          .join(' | '),
      ).toMatch(/manager PIN is not correct/),
    );

    await user.type(screen.getByLabelText('Manager PIN'), '730146');
    await user.click(screen.getByRole('button', { name: 'Approve void' }));
    expect(await screen.findByText(/This sale is voided/)).toBeTruthy();

    const decisions = calls.filter((c) => c.path === `/store/pos/sales/${SALE}/void/decision`);
    expect(decisions.map((d) => d.body)).toEqual([
      { managerUserId: MGR, pin: '111112', decision: 'approve' },
      { managerUserId: MGR, pin: '730146', decision: 'approve' },
    ]);
    // Each attempt is a new request (new Idempotency-Key) and comes from the registered device.
    expect(decisions[0]!.headers.get('Idempotency-Key')).not.toBe(
      decisions[1]!.headers.get('Idempotency-Key'),
    );
    expect(decisions[1]!.headers.get('X-Device-Token')).toBe(TILL.deviceToken);
    await waitFor(() =>
      expect(calls.find((c) => c.path === `/store/pos/sales/${SALE}/void`)!.body).toEqual({
        reason: 'Wrong size',
      }),
    );
  });

  it('is not offered without pos.sale.void', async () => {
    mockApi({ ...baseRoutes() });
    renderApp('/voids');
    expect(await screen.findByText('Not available here')).toBeTruthy();
  });
});
