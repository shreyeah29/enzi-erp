import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { line, mockApi, order, problem, renderApp, signInAs } from '../test/utils.js';

const confirmed = line({ lineNo: 1, status: 'confirmed' });

/** SECURITY_REVIEW M2: the customer token lives in memory; the refresh token is an httpOnly cookie. */
describe('customer session from the refresh cookie', () => {
  it('resumes after a reload through /auth/refresh (cookie only, CSRF header) and keeps nothing in storage', async () => {
    const api = mockApi({
      'POST /auth/refresh': { customerToken: 'resumed-token', expiresIn: 3600 },
      'GET /me/orders/ENZ-00000001': order([confirmed]),
    });
    renderApp('/account/orders/ENZ-00000001', api.fetch);
    expect(await screen.findByTestId('line-1')).toBeTruthy();
    const refresh = api.calls.find((c) => c.path === '/auth/refresh')!;
    expect(refresh.body).toBeUndefined();
    expect(refresh.headers['X-Requested-With']).toBe('XMLHttpRequest');
    expect(refresh.headers.Authorization).toBeUndefined();
    const get = api.calls.find((c) => c.path === '/me/orders/ENZ-00000001')!;
    expect(get.headers.Authorization).toBe('Bearer resumed-token');
    expect(Object.keys(localStorage)).toEqual([]);
  });

  it('shows the sign-in form when there is no session cookie', async () => {
    const api = mockApi({ 'POST /auth/refresh': problem(401, 'TOKEN_INVALID') });
    renderApp('/account/orders/ENZ-00000001', api.fetch);
    expect(await screen.findByLabelText('Mobile number')).toBeTruthy();
    expect(api.calls.some((c) => c.path.startsWith('/me/'))).toBe(false);
  });

  it('renews a rejected customer token from the cookie and retries the call once', async () => {
    signInAs('old-token');
    const api = mockApi({
      'POST /auth/refresh': { customerToken: 'new-token', expiresIn: 3600 },
      'GET /me/orders/ENZ-00000001': (c) =>
        c.headers.Authorization === 'Bearer new-token'
          ? order([confirmed])
          : problem(401, 'OMS_SESSION_INVALID'),
    });
    renderApp('/account/orders/ENZ-00000001', api.fetch);
    expect(within(await screen.findByTestId('line-1')).getByText('Confirmed')).toBeTruthy();
    expect(api.calls.filter((c) => c.path === '/auth/refresh')).toHaveLength(1);
  });

  it('signing out calls /auth/logout, which clears the cookie', async () => {
    signInAs();
    const api = mockApi({
      'GET /me': {
        customer: {
          id: 'c1',
          customerNo: 'C1',
          phone: '+919876543210',
          firstName: 'Asha',
          lastName: null,
          email: null,
          preferredChannel: null,
        },
        membership: null,
        consents: [],
      },
      'GET /me/orders': [],
      'POST /auth/logout': () => new Response(null, { status: 204 }),
    });
    renderApp('/account', api.fetch);
    (await screen.findByRole('button', { name: 'Sign out' })).click();
    await waitFor(() => expect(api.calls.some((c) => c.path === '/auth/logout')).toBe(true));
    const logout = api.calls.find((c) => c.path === '/auth/logout')!;
    expect(logout.headers['X-Requested-With']).toBe('XMLHttpRequest');
    expect(await screen.findByLabelText('Mobile number')).toBeTruthy();
  });
});
