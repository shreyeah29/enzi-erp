import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { json, ME, mockApi, problem, renderApp, TOKENS } from '../test/utils.js';

describe('Field sign-in', () => {
  it('asks for the TOTP code when the API answers MFA_REQUIRED, then opens the first allowed screen', async () => {
    const { calls } = mockApi({
      'POST /auth/login': ({ body }) =>
        (body as { totp?: string }).totp === '123456'
          ? json(TOKENS)
          : problem(401, 'MFA_REQUIRED', 'MFA code required'),
      'GET /auth/me': ME,
      'GET /field/qa/inspections': [],
    });
    const { tokens } = renderApp('/');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/Email/), 'qc@enzi.test');
    await user.type(screen.getByLabelText(/Password/), 'correct horse battery');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await user.type(await screen.findByLabelText(/Authentication code/), '123456');
    await user.click(screen.getByRole('button', { name: 'Verify' }));

    expect(await screen.findByText('My inspections')).toBeTruthy();
    expect(calls.filter((c) => c.path === '/auth/login')).toHaveLength(2);
    expect(tokens.getAccessToken()).toBe(TOKENS.accessToken);
    // Tokens stay out of web storage: the refresh token is an httpOnly cookie (SECURITY_REVIEW M2).
    expect(Object.keys(localStorage)).toEqual([]);
    // Bottom navigation shows only what the role may use (no production updates for a QC inspector).
    expect(screen.queryByRole('link', { name: /Production/ })).toBeNull();
    expect(screen.getByRole('link', { name: /Claims/ })).toBeTruthy();
  });
});
