import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ME, mockApi, renderApp, TOKENS } from '../../test/utils.js';
import { journalProblems } from './LedgerPages.js';

const std = { createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', rowVersion: 1 };

function session(permissions: string[], routes: Record<string, unknown>) {
  return mockApi({
    'POST /auth/refresh': TOKENS,
    'GET /auth/me': { ...ME, permissions },
    ...(routes as Record<string, object>),
  });
}

const line = (id: string, invNo: string, amount: string) => ({
  ...std,
  id,
  runId: 'r1',
  supplierInvoiceId: `inv-${id}`,
  supplierId: 'sup1',
  currency: 'INR',
  amountTxn: amount,
  bankSnapshot: { bankName: 'HDFC', accountNoMasked: 'XXXX1234' },
  status: 'included',
  holdReason: null,
  supplierInvoiceNo: invNo,
  dueDate: '2026-12-10',
  paidOn: null,
  bankReference: null,
  fxRateOnPaymentDate: null,
  amountFunctional: null,
  realisedFxGainLoss: null,
  journalId: null,
});

const run = (status: string) => ({
  ...std,
  id: 'r1',
  runNo: 'PR-2627-000004',
  legalEntityId: 'le1',
  bankAccountId: 'b1',
  runDate: '2026-12-04',
  dueBy: '2026-12-15',
  totalFunctional: '150000.0000',
  approvalRequestId: 'ap1',
  exportFileId: status === 'exported' ? 'f1' : null,
  status,
  preparedBy: 'u2',
  lines: [line('l1', 'TK/1101', '100000.0000'), line('l2', 'TK/1102', '50000.0000')],
});

describe('FIN payment run confirm', () => {
  it('confirms an exported run after asking, posting the bank reference and rejected lines', async () => {
    const user = userEvent.setup();
    const { calls } = session(['fin.ap.view', 'fin.ap.create'], {
      'GET /admin/payment-runs/:id': run('exported'),
      'POST /admin/payment-runs/r1/confirm': { ...run('confirmed'), realisedFxGainLoss: '0.0000' },
    });
    renderApp('/finance/payment-runs/r1', { signedIn: true });
    await user.click(await screen.findByRole('button', { name: 'Confirm payment' }));
    const drawer = await screen.findByRole('dialog', { name: /Confirm payment PR-2627-000004/ });

    // The bank reference is mandatory: nothing is posted without it.
    await user.click(within(drawer).getByRole('button', { name: 'Confirm payment' }));
    expect(await within(drawer).findByText('Bank reference is required')).toBeTruthy();
    expect(calls.some((c) => c.path.endsWith('/confirm'))).toBe(false);

    await user.type(within(drawer).getByRole('textbox', { name: /Bank reference/ }), 'UTR998877');
    await user.click(within(drawer).getByRole('checkbox', { name: /TK\/1102/ }));
    await user.click(within(drawer).getByRole('button', { name: 'Confirm payment' }));

    // A confirmation step summarises what will be posted; cancelling it posts nothing.
    const ask = await screen.findByRole('dialog', { name: /Confirm payment of PR-2627-000004\?/ });
    expect(within(ask).getByText(/1 payment\(s\).*UTR998877.*1 rejected line/)).toBeTruthy();
    await user.click(within(ask).getByRole('button', { name: 'Confirm payment' }));

    await screen.findByText(/PR-2627-000004 confirmed/);
    const post = calls.find((c) => c.method === 'POST' && c.path === '/admin/payment-runs/r1/confirm');
    expect(post?.body).toMatchObject({ bankReference: 'UTR998877', rejectedLineIds: ['l2'] });
    expect((post?.body as { paidOn: string }).paidOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('does not offer confirm before the bank file is exported', async () => {
    session(['fin.ap.view', 'fin.ap.create'], { 'GET /admin/payment-runs/:id': run('approved') });
    renderApp('/finance/payment-runs/r1', { signedIn: true });
    expect(await screen.findByRole('button', { name: 'Export bank file' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm payment' })).toBeNull();
  });

  it('hides confirm, export and cancel without fin.ap.create', async () => {
    session(['fin.ap.view', 'fin.payment.approve'], { 'GET /admin/payment-runs/:id': run('exported') });
    renderApp('/finance/payment-runs/r1', { signedIn: true });
    await screen.findByRole('heading', { name: 'Payment run PR-2627-000004' });
    expect(screen.queryByRole('button', { name: 'Confirm payment' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Export bank file/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel run' })).toBeNull();
  });
});

describe('FIN manual journal validation', () => {
  const l = (accountId: string | null, debit: string, credit: string) => ({
    key: Math.random(),
    accountId,
    debit,
    credit,
    memo: '',
  });
  it('accepts a balanced journal and rejects unbalanced or one-sided lines', () => {
    expect(journalProblems('Accrual for rent', [l('a', '100', ''), l('b', '', '100')])).toEqual([]);
    expect(journalProblems('Accrual for rent', [l('a', '100', ''), l('b', '', '90')])).toContain(
      'Debits and credits must balance.',
    );
    expect(journalProblems('Accrual', [l('a', '100', '100'), l(null, '', '')])).toEqual(
      expect.arrayContaining(['Line 1: enter either a debit or a credit.', 'Line 2: choose an account.']),
    );
  });
});
