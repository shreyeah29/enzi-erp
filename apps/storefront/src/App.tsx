import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { isApiError, type CommerceClient } from './api/client.js';
import type { createAppRouter } from './router.js';
import { StoreProvider } from './state/store.js';

export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        refetchOnWindowFocus: false,
        retry: (n, e) => !(isApiError(e) && e.status >= 400 && e.status < 500) && n < 2,
      },
    },
  });
}

export function App({
  client,
  queryClient,
  router,
}: {
  client: CommerceClient;
  queryClient: QueryClient;
  router: ReturnType<typeof createAppRouter>;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <StoreProvider client={client}>
        <RouterProvider router={router} />
      </StoreProvider>
    </QueryClientProvider>
  );
}
