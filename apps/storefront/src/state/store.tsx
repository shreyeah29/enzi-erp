import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { type CommerceClient, isApiError } from '../api/client.js';
import { type CommerceApi, commerceApi } from '../api/commerce.js';
import type { Cart, CustomerToken } from '../api/types.js';

const CART_KEY = 'enzi.cartToken';

interface StoreValue {
  api: CommerceApi;
  signedIn: boolean;
  /** True until the start-up check of the refresh cookie has finished (pages that need a session wait for it). */
  resuming: boolean;
  signIn: (t: CustomerToken) => void;
  signOut: () => void;
  cartToken: string | null;
  setCartToken: (t: string | null) => void;
}

const Ctx = createContext<StoreValue | null>(null);

/**
 * App-wide state: the Commerce API, the customer session (token in memory, refresh token in an httpOnly cookie) and
 * the cart token (localStorage).
 */
export function StoreProvider({ client, children }: { client: CommerceClient; children: ReactNode }) {
  const qc = useQueryClient();
  const api = useMemo(() => commerceApi(client), [client]);
  const [signedIn, setSignedIn] = useState(() => !!client.tokens.get());
  const [resuming, setResuming] = useState(() => !client.tokens.get());

  // Resume the session after a reload: the httpOnly refresh cookie (if any) gives a new customer token.
  useEffect(() => {
    if (client.tokens.get()) return;
    let cancelled = false;
    void client.refresh().then((ok) => {
      if (cancelled) return;
      setResuming(false);
      if (ok) {
        setSignedIn(true);
        void qc.invalidateQueries();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [client, qc]);
  const [cartToken, setCartTokenState] = useState<string | null>(() => localStorage.getItem(CART_KEY));

  const signIn = useCallback(
    (t: CustomerToken) => {
      client.tokens.set(t.customerToken, t.expiresIn);
      setSignedIn(true);
      void qc.invalidateQueries();
    },
    [client, qc],
  );
  const signOut = useCallback(() => {
    void client.logout().catch(() => undefined); // revokes the refresh token and clears the cookie
    setSignedIn(false);
    qc.removeQueries({ queryKey: ['me'] });
  }, [client, qc]);
  useEffect(
    () =>
      client.onSessionInvalid(() => {
        setSignedIn(false);
        qc.removeQueries({ queryKey: ['me'] });
      }),
    [client, qc],
  );
  const setCartToken = useCallback((t: string | null) => {
    if (t) localStorage.setItem(CART_KEY, t);
    else localStorage.removeItem(CART_KEY);
    setCartTokenState(t);
  }, []);

  const value = useMemo(
    () => ({ api, signedIn, resuming, signIn, signOut, cartToken, setCartToken }),
    [api, signedIn, resuming, signIn, signOut, cartToken, setCartToken],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useStore(): StoreValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useStore outside StoreProvider');
  return v;
}

/** The open cart, or null. A cart that expired or was checked out is forgotten. */
export function useCart() {
  const { api, cartToken, setCartToken } = useStore();
  return useQuery({
    queryKey: ['cart', cartToken],
    enabled: !!cartToken,
    queryFn: async (): Promise<Cart | null> => {
      try {
        const c = await api.cart(cartToken!);
        if (c.status !== 'open') {
          setCartToken(null);
          return null;
        }
        return c;
      } catch (e) {
        if (isApiError(e) && e.status === 404) {
          setCartToken(null);
          return null;
        }
        throw e;
      }
    },
  });
}

/** Add one unit of a SKU to the cart, creating the cart when there is none (or the old one is gone). */
export function useAddToCart() {
  const { api, cartToken, setCartToken } = useStore();
  const qc = useQueryClient();
  return async (skuId: string) => {
    let cart: Cart | null = null;
    if (cartToken) {
      try {
        const current = await api.cart(cartToken);
        if (current.status === 'open') {
          const qty = (current.lines.find((l) => l.skuId === skuId)?.qty ?? 0) + 1;
          cart = await api.setCartLine(cartToken, skuId, qty);
        }
      } catch (e) {
        if (!isApiError(e) || (e.status !== 404 && e.code !== 'OMS_CART_CLOSED')) throw e;
      }
    }
    if (!cart) cart = await api.createCart([{ skuId, qty: 1 }]);
    setCartToken(cart.cartToken);
    qc.setQueryData(['cart', cart.cartToken], cart);
    return cart;
  };
}
