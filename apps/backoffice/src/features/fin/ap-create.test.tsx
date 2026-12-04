import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { json, ME, mockApi, problem, renderApp, TOKENS } from '../../test/utils.js';

const std = { createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', rowVersion: 1 };

function session(permissions: string[], routes: Record<string, unknown>) {
  return mockApi({
    'POST /auth/refresh': TOKENS,
    'GET /auth/me': { ...ME, permissions },
    ...(routes as Record<string, object>),
  });
}

const BASE = {
  'GET /admin/supplier-invoices': [],
  'GET /admin/legal-entities': [
    { ...std, id: 'le1', code: 'ENZI-IN', name: 'ENZI India Pvt Ltd', functionalCurrency: 'INR' },
  ],
  'GET /admin/src/suppliers': [
    {
      ...std,
      id: 'sup1',
      supplierCode: 'TK01',
      legalName: 'Tiruppur Knits',
      currency: 'INR',
      status: 'approved',
    },
    { ...std, id: 'sup2', supplierCode: 'BL01', legalName: 'Blocked Co', currency: 'INR', status: 'blocked' },
  ],
};
const PERMS = ['fin.ap.view', 'fin.ap.create', 'org.legal_entity.view', 'src.supplier.view'];

async function fill(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByRole('heading', { name: 'New supplier invoice' });
  await user.click(screen.getByRole('combobox', { name: /^Supplier/ }));
  expect(screen.queryByRole('option', { name: /BL01/, hidden: true })).toBeNull();
  await user.click(await screen.findByRole('option', { name: /TK01/, hidden: true }));
  await user.type(screen.getByRole('textbox', { name: /Supplier invoice no/ }), 'TK/1201');
  await user.type(screen.getByRole('textbox', { name: 'Description line 1' }), 'Studio legging, black');
  await user.type(screen.getByRole('textbox', { name: 'Qty line 1' }), '100');
  await user.type(screen.getByRole('textbox', { name: 'Unit price line 1' }), '410');
  await user.type(screen.getByRole('textbox', { name: 'PO unit price line 1' }), '410');
  await user.type(screen.getByRole('textbox', { name: 'Received qty line 1' }), '100');
  await user.type(screen.getByRole('textbox', { name: 'Tax amount' }), '2050');
}

describe('FIN supplier invoice creation', () => {
  it('hides New supplier invoice without fin.ap.create', async () => {
    session(['fin.ap.view', 'org.legal_entity.view'], BASE);
    renderApp('/finance/supplier-invoices', { signedIn: true });
    await screen.findByRole('heading', { name: 'Supplier invoices' });
    expect(screen.queryByRole('button', { name: 'New supplier invoice' })).toBeNull();
  });

  it('shows running totals and saves the invoice with match references', async () => {
    const user = userEvent.setup();
    const { calls } = session(PERMS, {
      ...BASE,
      'POST /admin/supplier-invoices': () =>
        json({ ...std, id: 'inv9', supplierInvoiceNo: 'TK/1201', hold: false, lines: [] }, 201),
      'GET /admin/supplier-invoices/:id': () => new Promise<Response>(() => {}), // the test only checks the navigation
    });
    renderApp('/finance/supplier-invoices', { signedIn: true });
    await user.click(await screen.findByRole('button', { name: 'New supplier invoice' }));
    await fill(user);

    await waitFor(() => expect(screen.getByLabelText('Invoice total').textContent).toMatch(/43,050/));
    expect(screen.getByLabelText('Net amount').textContent).toMatch(/41,000/);
    await user.click(screen.getByRole('button', { name: 'Save invoice' }));

    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.method === 'POST' && c.path === '/admin/supplier-invoices');
    expect(post?.body).toMatchObject({
      legalEntityId: 'le1',
      supplierId: 'sup1',
      supplierInvoiceNo: 'TK/1201',
      invoiceType: 'fg',
      currency: 'INR',
      amountTax: '2050',
      lines: [
        {
          description: 'Studio legging, black',
          qty: '100',
          unitPrice: '410',
          expectedUnitPrice: '410',
          receivedQty: '100',
        },
      ],
    });
    await waitFor(() => expect(calls.some((c) => c.path === '/admin/supplier-invoices/inv9')).toBe(true));
  });

  it('explains a duplicate supplier invoice number', async () => {
    const user = userEvent.setup();
    session(PERMS, {
      ...BASE,
      'POST /admin/supplier-invoices': problem(409, 'FIN_DUPLICATE_SUPPLIER_INVOICE', 'Duplicate'),
    });
    renderApp('/finance/supplier-invoices/new', { signedIn: true });
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Save invoice' }));
    await screen.findByText('Invoice already entered');
    expect(screen.getByText(/TK\/1201 is already entered for Tiruppur Knits/)).toBeTruthy();
  });
});
