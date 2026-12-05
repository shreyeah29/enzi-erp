import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { baseRoutes, ME, mockApi, problem, renderApp, TILL, TOKENS } from '../test/utils.js';

const STAFF = [
  { userId: ME.id, displayName: 'Asha Staff' },
  { userId: '00000000-0000-0000-0000-000000000002', displayName: 'Ravi Manager' },
];

async function pickStaff(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole('combobox', { name: 'Staff' }));
  await user.click(await screen.findByRole('option', { name, hidden: true }));
}

describe('Staff PIN sign-in on the till (spec §7.7)', () => {
  it('signs in with the staff picker and PIN, sending the device token', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      ...baseRoutes(),
      'GET /auth/pin-login/staff': STAFF,
      'POST /auth/pin-login': TOKENS,
      'GET /auth/me': { ...ME, pinSet: true, deviceId: '00000000-0000-0000-0000-0000000000d1' },
    });
    renderApp('/', { signedIn: false });

    expect(await screen.findByText(/Sign in with your PIN/)).toBeTruthy();
    await pickStaff(user, 'Asha Staff');
    await user.type(screen.getByLabelText('PIN'), '48a2915');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByText(/Staff: Asha Staff/)).toBeTruthy();
    const login = calls.find((c) => c.path === '/auth/pin-login')!;
    expect(login.body).toEqual({ userId: ME.id, pin: '482915' });
    expect(login.headers.get('X-Device-Token')).toBe(TILL.deviceToken);
    const staff = calls.find((c) => c.path === '/auth/pin-login/staff')!;
    expect(staff.headers.get('X-Device-Token')).toBe(TILL.deviceToken);
    // The PIN session is device-bound: every later call carries the device token.
    const me = calls.find((c) => c.path === '/auth/me')!;
    expect(me.headers.get('X-Device-Token')).toBe(TILL.deviceToken);
    // A PIN session cannot set the PIN, so the account menu does not offer it.
    await user.click(screen.getByRole('button', { name: 'Account' }));
    expect(screen.queryByRole('menuitem', { name: /my PIN/ })).toBeNull();
  });

  it('explains a locked PIN and a store the user has no role at', async () => {
    const user = userEvent.setup();
    let code = 'PIN_LOCKED';
    mockApi({
      ...baseRoutes(),
      'GET /auth/pin-login/staff': STAFF,
      'POST /auth/pin-login': () => problem(code === 'PIN_LOCKED' ? 401 : 403, code),
    });
    renderApp('/', { signedIn: false });
    await pickStaff(user, 'Asha Staff');
    await user.type(screen.getByLabelText('PIN'), '000001');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/locked after 5 wrong attempts/);
    expect((screen.getByLabelText('PIN') as HTMLInputElement).value).toBe('');

    code = 'PIN_STORE_NOT_ALLOWED';
    await user.type(screen.getByLabelText('PIN'), '000001');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/no role at this store/));
  });

  it('keeps email and password for set-up and first sign-in, then lets the user set a PIN', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      ...baseRoutes(),
      'GET /auth/pin-login/staff': [],
      'POST /auth/login': TOKENS,
      'GET /auth/me': { ...ME, pinSet: false, deviceId: null },
      'POST /auth/pin': () => new Response(null, { status: 204 }),
    });
    renderApp('/', { signedIn: false });
    await user.click(await screen.findByRole('button', { name: /Use email and password/ }));
    await user.type(await screen.findByLabelText(/Email/), 'asha@enzi.test');
    await user.type(screen.getByLabelText(/^Password/), 'secret-pass');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await screen.findByText(/Staff: Asha Staff/);

    // On slow runners a late re-render after sign-in can close the menu, so retry open → click → dialog.
    let dialog: HTMLElement | null = null;
    for (let i = 0; i < 5 && !dialog; i++) {
      await user.click(screen.getByRole('button', { name: 'Account' }));
      const item = await screen
        .findByRole('menuitem', { name: 'Set my PIN' }, { timeout: 1500 })
        .catch(() => null);
      if (!item) continue;
      fireEvent.click(item); // direct click: on slow runners the menu transition can swallow pointer clicks
      dialog = await screen
        .findByRole('dialog', { name: 'Set my till PIN' }, { timeout: 2000 })
        .catch(() => null);
    }
    if (!dialog) {
      const all = screen.queryAllByRole('dialog', { hidden: true });
      const items = screen.queryAllByRole('menuitem', { hidden: true }).map((e) => e.textContent);
      throw new Error(
        `the Set my till PIN dialog never opened; dialogs=${JSON.stringify(
          all.map((d) => [
            d.getAttribute('aria-labelledby'),
            d.textContent?.slice(0, 60),
            d.closest('[style*="display: none"]') !== null,
          ]),
        )}; menuitems=${JSON.stringify(items)}; body=${document.body.innerHTML.length}`,
      );
    }
    await user.type(within(dialog).getByLabelText('Current password'), 'secret-pass');
    await user.type(within(dialog).getByLabelText('New PIN'), '482915');
    await user.type(within(dialog).getByLabelText('Repeat the PIN'), '482916');
    await user.click(within(dialog).getByRole('button', { name: 'Save PIN' }));
    expect(within(dialog).getByRole('alert').textContent).toMatch(/do not match/);
    await user.clear(within(dialog).getByLabelText('Repeat the PIN'));
    await user.type(within(dialog).getByLabelText('Repeat the PIN'), '482915');
    await user.click(within(dialog).getByRole('button', { name: 'Save PIN' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/auth/pin')).toBe(true));
    expect(calls.find((c) => c.path === '/auth/pin')!.body).toEqual({
      currentPassword: 'secret-pass',
      pin: '482915',
    });
  });

  it('a device without a token (handheld) signs in with email and password only', async () => {
    mockApi({ ...baseRoutes() });
    renderApp('/', {
      signedIn: false,
      device: { mode: 'handheld', locationId: TILL.locationId, locationLabel: 'MUM01' },
    });
    expect(await screen.findByLabelText(/Email/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Sign in with your PIN/ })).toBeNull();
  });
});
