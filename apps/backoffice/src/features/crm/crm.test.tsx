import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ME, mockApi, renderApp, TOKENS } from '../../test/utils.js';

const base = {
  id: 'c1',
  customerNo: 'CUS-000123',
  firstName: 'Priya',
  preferredChannel: 'whatsapp',
  createdChannel: 'store',
  createdLocationId: null,
  status: 'active',
  mergedIntoId: null,
  anonymisedAt: null,
  createdAt: '2026-11-01T00:00:00Z',
  rowVersion: 1,
  addresses: [],
  consents: [],
};
const maskedCustomer = {
  ...base,
  phone: '+91•••••••210',
  lastName: 'S•••',
  email: 'p•••@example.com',
  birthDate: null,
  piiMasked: true,
};
const clearCustomer = {
  ...base,
  phone: '+919876543210',
  lastName: 'Sharma',
  email: 'priya@example.com',
  birthDate: '1994-05-02',
  piiMasked: false,
};

function session(permissions: string[], customer: object) {
  return mockApi({
    'POST /auth/refresh': TOKENS,
    'GET /auth/me': { ...ME, permissions },
    'GET /admin/crm/customers/:id': customer,
  });
}

describe('CRM customer detail: PII masking', () => {
  it('shows masked values and no reveal without crm.customer.view_pii', async () => {
    session(['crm.customer.view'], maskedCustomer);
    renderApp('/customers/list/c1', { signedIn: true });
    expect(await screen.findByText('+91•••••••210')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Reveal/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Deletion request/ })).toBeNull();
  });

  it('masks by default and reveals on demand with crm.customer.view_pii', async () => {
    const user = userEvent.setup();
    session(['crm.customer.view', 'crm.customer.view_pii'], clearCustomer);
    renderApp('/customers/list/c1', { signedIn: true });
    expect(await screen.findByText('+91•••••••210')).toBeTruthy();
    expect(screen.queryByText('+919876543210')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Reveal phone' }));
    expect(await screen.findByText('+919876543210')).toBeTruthy();
  });
});
