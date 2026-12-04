import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ME, mockApi, renderApp, TOKENS } from '../test/utils.js';
import { NAV, visibleNav } from './nav.js';

const health = {
  status: 'ok',
  service: 'enzi-api',
  version: '1.0.0',
  time: new Date().toISOString(),
  checks: { database: { status: 'up' } },
};

function signedInAs(permissions: string[]) {
  mockApi({
    'POST /auth/refresh': TOKENS,
    'GET /auth/me': { ...ME, permissions },
    'GET /health': health,
    'GET /admin/approvals/inbox': [],
    'GET /admin/users': [],
  });
}

describe('visibleNav', () => {
  it('keeps items the user holds and placeholders, and drops empty groups', () => {
    const can = (p: string | undefined) => !p || p === 'wf.approval.view';
    const groups = visibleNav(can);
    const labels = groups.map((g) => g.label);
    expect(labels).toContain('Approvals');
    expect(labels).not.toContain('Admin');
    expect(labels).not.toContain('Organisation');
    // Groups holding a placeholder stay visible; groups of delivered modules need a permission.
    expect(labels).toEqual(expect.arrayContaining(['Product (PIM)', 'Finance', 'Reports']));
    expect(labels).not.toContain('Inventory');
    expect(labels).not.toContain('People (HR)');
    // Finance keeps its Tax placeholder but drops permission-gated items.
    const finance = groups.find((g) => g.label === 'Finance')!;
    expect(finance.items.map((i) => i.label)).toEqual(['Tax']);
  });

  it('shows an any-of item when the user holds one of its permissions', () => {
    const payroll = (perms: string[]) =>
      visibleNav((p) => !p || perms.includes(p))
        .find((g) => g.label === 'People (HR)')
        ?.items.some((i) => i.label === 'Payroll') ?? false;
    expect(payroll([])).toBe(false);
    expect(payroll(['hr.compensation.view'])).toBe(true);
    expect(payroll(['hr.payroll.manage'])).toBe(true);
  });

  it('every real item names a permission', () => {
    for (const g of NAV)
      for (const i of g.items) if (!i.later) expect(i.permission ?? i.anyOf?.[0], i.to).toBeTruthy();
  });
});

describe('permission-aware navigation', () => {
  it('shows only the modules the signed-in user may open', async () => {
    signedInAs(['wf.approval.view']);
    renderApp('/', { signedIn: true });
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    expect(within(nav).getByText('Approvals')).toBeTruthy();
    expect(within(nav).getByText('Product (PIM)')).toBeTruthy();
    expect(within(nav).queryByText('Admin')).toBeNull();
    expect(within(nav).queryByText('Organisation')).toBeNull();
  });

  it('shows Admin for user administrators', async () => {
    signedInAs(['iam.user.view', 'audit.log.view']);
    renderApp('/', { signedIn: true });
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    expect(within(nav).getByText('Admin')).toBeTruthy();
    expect(within(nav).queryByText('Approvals')).toBeNull();
  });

  it('blocks a page opened by URL without the permission', async () => {
    signedInAs(['wf.approval.view']);
    renderApp('/admin/users', { signedIn: true });
    expect(await screen.findByText('You do not have access to this page')).toBeTruthy();
  });

  it('shows the coming-later page for placeholder modules', async () => {
    signedInAs([]);
    renderApp('/finance/tax', { signedIn: true });
    expect(await screen.findByText('Coming in a later milestone')).toBeTruthy();
  });
});
