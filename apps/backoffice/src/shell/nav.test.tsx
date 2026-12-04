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
    // Placeholders for later modules are always shown.
    expect(labels).toEqual(
      expect.arrayContaining(['Product (PIM)', 'Sourcing', 'Inventory', 'Customers', 'People (HR)']),
    );
    // Finance keeps its placeholders but drops Fiscal periods without org.legal_entity.view.
    const finance = groups.find((g) => g.label === 'Finance')!;
    expect(finance.items.map((i) => i.label)).not.toContain('Fiscal periods');
  });

  it('every real item names a permission', () => {
    for (const g of NAV) for (const i of g.items) if (!i.later) expect(i.permission, i.to).toBeTruthy();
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
    renderApp('/sourcing/contracts', { signedIn: true });
    expect(await screen.findByText('Coming in a later milestone')).toBeTruthy();
  });
});
