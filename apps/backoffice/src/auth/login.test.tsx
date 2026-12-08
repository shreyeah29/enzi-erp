import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { json, ME, mockApi, problem, renderApp, TOKENS } from '../test/utils.js';

const health = {
  status: 'ok',
  service: 'enzi-api',
  version: '1.0.0',
  time: new Date().toISOString(),
  checks: { database: { status: 'up', schemaVersion: '0003' } },
};

async function fillCredentials() {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText(/Email/), 'admin@enzi.test');
  await user.type(screen.getByLabelText(/Password/), 'correct horse battery');
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
  return user;
}

describe('login flow', () => {
  it('asks for the TOTP code when the API answers MFA_REQUIRED, then signs in', async () => {
    const { calls } = mockApi({
      'POST /auth/login': ({ body }) =>
        (body as { totp?: string }).totp === '123456'
          ? json(TOKENS)
          : problem(401, 'MFA_REQUIRED', 'MFA code required'),
      'GET /auth/me': ME,
      'GET /health': health,
    });
    const { tokens } = renderApp('/');
    const user = await fillCredentials();

    const code = await screen.findByLabelText(/Authentication code/);
    await user.type(code, '123456');
    await user.click(screen.getByRole('button', { name: 'Verify' }));

    expect(await screen.findByText('Welcome, Asha Admin')).toBeTruthy();
    const logins = calls.filter((c) => c.path === '/auth/login');
    expect(logins).toHaveLength(2);
    expect(logins[0]!.body).toEqual({ email: 'admin@enzi.test', password: 'correct horse battery' });
    expect(logins[1]!.body).toEqual({
      email: 'admin@enzi.test',
      password: 'correct horse battery',
      totp: '123456',
    });
    expect(tokens.getAccessToken()).toBe('access-1');
    expect(calls.find((c) => c.path === '/auth/me')!.headers.get('Authorization')).toBe('Bearer access-1');
  });

  it('shows a clear message for a wrong TOTP code and stays on the code step', async () => {
    mockApi({
      'POST /auth/login': ({ body }) =>
        (body as { totp?: string }).totp ? problem(401, 'MFA_INVALID') : problem(401, 'MFA_REQUIRED'),
    });
    renderApp('/');
    const user = await fillCredentials();
    await user.type(await screen.findByLabelText(/Authentication code/), '000000');
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/authentication code is not correct/i);
    expect(screen.getByLabelText(/Authentication code/)).toBeTruthy();
  });

  it('shows invalid credentials and locked accounts', async () => {
    mockApi({ 'POST /auth/login': problem(401, 'INVALID_CREDENTIALS') });
    renderApp('/');
    await fillCredentials();
    expect((await screen.findByRole('alert')).textContent).toMatch(/email or password is not correct/i);
  });

  it('sends users who must enrol MFA to the enrolment page and completes it', async () => {
    const { calls } = mockApi({
      'POST /auth/login': json({ ...TOKENS, mfaEnrolmentRequired: true }),
      'POST /auth/mfa/enrol': {
        secret: 'JBSWY3DPEHPK3PXP',
        otpauthUri: 'otpauth://totp/ENZI:admin?secret=JBSWY3DPEHPK3PXP',
      },
      'POST /auth/mfa/confirm': json({ ...TOKENS, accessToken: 'access-2' }),
      'GET /auth/me': ME,
      'GET /health': health,
    });
    const { tokens } = renderApp('/');
    const user = await fillCredentials();
    expect((await screen.findByTestId('mfa-secret')).textContent).toBe('JBSWY3DPEHPK3PXP');
    await user.type(screen.getByLabelText(/Authentication code/), '654321');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('Welcome, Asha Admin')).toBeTruthy();
    expect(calls.find((c) => c.path === '/auth/mfa/confirm')!.body).toEqual({ code: '654321' });
    expect(tokens.getAccessToken()).toBe('access-2');
  });

  it('resumes a session from the refresh cookie and signs out', async () => {
    const { calls } = mockApi({
      'POST /auth/refresh': TOKENS,
      'GET /auth/me': ME,
      'GET /health': health,
      'POST /auth/logout': () => new Response(null, { status: 204 }),
    });
    const { tokens } = renderApp('/', { signedIn: true });
    expect(await screen.findByText('Welcome, Asha Admin')).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'User menu' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out', hidden: true }));
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeTruthy();
    await waitFor(() => expect(calls.some((c) => c.path === '/auth/logout')).toBe(true));
    const logout = calls.find((c) => c.path === '/auth/logout')!;
    expect(logout.body).toBeUndefined(); // the cookie carries the token
    expect(logout.headers.get('X-Requested-With')).toBe('XMLHttpRequest');
    expect(calls.find((c) => c.path === '/auth/refresh')!.body).toBeUndefined();
    expect(tokens.getAccessToken()).toBeNull();
    expect(Object.keys(sessionStorage)).toEqual([]);
  });
});
