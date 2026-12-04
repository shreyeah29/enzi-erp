import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ME, mockApi, renderApp, TOKENS } from '../../test/utils.js';

const std = { createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', rowVersion: 1 };

const employee = {
  ...std,
  id: 'e1',
  employeeNo: 'EMP-007',
  legalEntityId: 'le1',
  userId: null,
  fullName: 'Meera Iyer',
  personalPhone: '987••••210',
  personalEmail: 'm•••@example.com',
  employmentType: 'full_time',
  jobTitle: 'Merchandiser',
  department: 'Sourcing',
  locationId: null,
  countryCode: 'IN',
  managerEmployeeId: null,
  startDate: '2025-04-01',
  endDate: null,
  status: 'active',
  manager: null,
};

const compensation = [
  {
    id: 'c1',
    employeeId: 'e1',
    payBasis: 'monthly',
    amount: '85000.0000',
    currency: 'INR',
    effectiveFrom: '2026-04-01',
    note: 'Annual revision',
  },
];

function session(permissions: string[]) {
  return mockApi({
    'POST /auth/refresh': TOKENS,
    'GET /auth/me': { ...ME, permissions },
    'GET /admin/employees/:id': employee,
    'GET /admin/employees/:id/compensation': compensation,
    'GET /admin/employees/:id/bank': {
      id: 'b1',
      employeeId: 'e1',
      bankName: 'HDFC Bank',
      accountNo: '50100012345678',
      ifscSwift: 'HDFC0001234',
      updatedAt: '2026-12-01T00:00:00Z',
    },
  });
}

describe('HR employee detail: restricted compensation (AC-45)', () => {
  it('neither shows nor fetches compensation or bank without hr.compensation.view', async () => {
    const { calls } = session(['hr.employee.view']);
    renderApp('/people/employees/e1', { signedIn: true });
    expect(await screen.findByText('EMP-007 · Meera Iyer')).toBeTruthy();
    expect(screen.queryByText(/Compensation/)).toBeNull();
    expect(screen.queryByText(/85,000/)).toBeNull();
    expect(calls.some((c) => c.path.endsWith('/compensation'))).toBe(false);
    expect(calls.some((c) => c.path.endsWith('/bank'))).toBe(false);
  });

  it('shows the history with hr.compensation.view; bank details only on reveal; no record button without manage', async () => {
    const user = userEvent.setup();
    const { calls } = session(['hr.employee.view', 'hr.compensation.view']);
    renderApp('/people/employees/e1', { signedIn: true });
    expect(await screen.findByText('Compensation (restricted)')).toBeTruthy();
    const grid = await screen.findByRole('table', { name: 'Compensation history' });
    expect(await within(grid).findByText('₹85,000.00')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Record compensation' })).toBeNull();

    expect(calls.some((c) => c.path.endsWith('/bank'))).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Reveal bank account' }));
    expect(await screen.findByText(/50100012345678/)).toBeTruthy();
    expect(calls.filter((c) => c.path === '/admin/employees/e1/bank')).toHaveLength(1);
  });
});
