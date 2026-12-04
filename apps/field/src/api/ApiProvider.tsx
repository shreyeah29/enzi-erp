import { createContext, type ReactNode, useContext, useMemo } from 'react';
import type { ApiClient } from './client.js';
import { type Endpoints, endpoints } from './endpoints.js';

const Ctx = createContext<{ client: ApiClient; api: Endpoints } | null>(null);

export function ApiProvider({ client, children }: { client: ApiClient; children: ReactNode }) {
  const value = useMemo(() => ({ client, api: endpoints(client) }), [client]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

function useCtx() {
  const v = useContext(Ctx);
  if (!v) throw new Error('ApiProvider missing');
  return v;
}

/** Typed endpoint functions. */
export const useApi = (): Endpoints => useCtx().api;
export const useApiClient = (): ApiClient => useCtx().client;
