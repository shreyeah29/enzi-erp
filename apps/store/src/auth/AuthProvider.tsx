import { useQueryClient } from '@tanstack/react-query';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useApi, useApiClient } from '../api/ApiProvider.js';
import type { Me, TokenPairResponse } from '../api/types.js';

export type AuthStatus = 'initialising' | 'anonymous' | 'mfa_enrolment' | 'authenticated';

export interface AuthState {
  status: AuthStatus;
  me: Me | null;
  /** Why the user was sent back to the sign-in page, if not by their own choice. */
  notice: string | null;
  login(email: string, password: string, totp?: string): Promise<void>;
  /** Staff PIN sign-in on this registered device (spec §7.7); the session is bound to the device. */
  pinLogin(userId: string, pin: string): Promise<void>;
  completeMfaEnrolment(code: string): Promise<void>;
  logout(): Promise<void>;
  /** True when the user holds the permission in any scope (the API enforces scope per record). */
  can(permission: string | undefined): boolean;
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const client = useApiClient();
  const api = useApi();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<AuthStatus>('initialising');
  const [me, setMe] = useState<Me | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const signOutLocally = useCallback(
    (message: string | null) => {
      client.tokens.clear();
      queryClient.clear();
      setMe(null);
      setNotice(message);
      setStatus('anonymous');
    },
    [client, queryClient],
  );

  const loadMe = useCallback(async () => {
    const profile = await api.auth.me();
    setMe(profile);
    setStatus('authenticated');
  }, [api]);

  const accept = useCallback(
    async (pair: TokenPairResponse) => {
      client.tokens.set(pair);
      setNotice(null);
      if (pair.mfaEnrolmentRequired) {
        setStatus('mfa_enrolment');
        return;
      }
      await loadMe();
    },
    [client, loadMe],
  );

  // Session events raised by the API client.
  useEffect(
    () =>
      client.subscribe((e) => {
        if (e === 'session_expired') signOutLocally('Your session has ended. Please sign in again.');
        else setStatus('mfa_enrolment');
      }),
    [client, signOutLocally],
  );

  // Resume a session when the app opens again (refresh token in localStorage, see tokens.ts).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!client.tokens.getRefreshToken()) {
        if (!cancelled) setStatus('anonymous');
        return;
      }
      const ok = await client.refresh();
      if (cancelled) return;
      if (!ok) {
        setStatus('anonymous');
        return;
      }
      try {
        await loadMe();
      } catch {
        // MFA_ENROLMENT_REQUIRED is handled by the event above; anything else means sign in again.
        if (!cancelled) setStatus((s) => (s === 'mfa_enrolment' ? s : 'anonymous'));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, loadMe]);

  const login = useCallback(
    async (email: string, password: string, totp?: string) => {
      const pair = await api.auth.login({ email, password, ...(totp ? { totp } : {}) });
      await accept(pair);
    },
    [api, accept],
  );

  const pinLogin = useCallback(
    async (userId: string, pin: string) => {
      const pair = await api.auth.pinLogin(userId, pin);
      await accept(pair);
    },
    [api, accept],
  );

  const completeMfaEnrolment = useCallback(
    async (code: string) => {
      const pair = await api.auth.mfaConfirm(code);
      await accept({ ...pair, mfaEnrolmentRequired: false });
    },
    [api, accept],
  );

  const logout = useCallback(async () => {
    const rt = client.tokens.getRefreshToken();
    if (rt) {
      try {
        await api.auth.logout(rt);
      } catch {
        // The local session ends regardless; the token expires server-side.
      }
    }
    signOutLocally(null);
  }, [api, client, signOutLocally]);

  const can = useCallback(
    (permission: string | undefined) => !permission || (me?.permissions.includes(permission) ?? false),
    [me],
  );

  const value = useMemo<AuthState>(
    () => ({ status, me, notice, login, pinLogin, completeMfaEnrolment, logout, can }),
    [status, me, notice, login, pinLogin, completeMfaEnrolment, logout, can],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error('AuthProvider missing');
  return v;
}

/** Render children only when the user holds the permission (spec §12.1: disallowed actions are hidden). */
export function Can({ permission, children }: { permission: string; children: ReactNode }) {
  return useAuth().can(permission) ? <>{children}</> : null;
}
