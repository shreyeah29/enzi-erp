import { MutationCache, QueryClient } from '@tanstack/react-query';
import { isApiError } from './api/client.js';
import { notifyError } from './components/notify.js';

declare module '@tanstack/react-query' {
  interface Register {
    mutationMeta: { handlesErrors?: boolean };
  }
}

/**
 * Query client with Back Office defaults: failed mutations show an error toast (problem title and code) unless
 * the mutation handles errors itself; auth and permission errors are not retried.
 */
export function createQueryClient(): QueryClient {
  const client: QueryClient = new QueryClient({
    mutationCache: new MutationCache({
      onError: (error, _v, _c, mutation) => {
        if (isApiError(error) && error.code === 'STALE_ROW_VERSION') void client.invalidateQueries();
        if (!mutation.meta?.handlesErrors) notifyError(error);
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        refetchOnWindowFocus: false,
        retry: (count, error) => {
          if (isApiError(error) && error.status >= 400 && error.status < 500) return false;
          return count < 2;
        },
      },
    },
  });
  return client;
}
