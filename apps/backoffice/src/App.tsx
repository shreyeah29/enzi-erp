import { createTheme, MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type AnyRouter, RouterProvider } from '@tanstack/react-router';
import { ApiProvider } from './api/ApiProvider.js';
import type { ApiClient } from './api/client.js';
import { AuthProvider } from './auth/AuthProvider.js';
import { ConfirmProvider } from './components/ConfirmDialog.js';

/** Dense, keyboard-friendly defaults for data-heavy ERP screens (spec §12.1). */
export const theme = createTheme({
  primaryColor: 'indigo',
  defaultRadius: 'sm',
  fontFamily: 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  components: {
    TextInput: { defaultProps: { size: 'sm' } },
    Select: { defaultProps: { size: 'sm' } },
  },
});

export function App({
  client,
  queryClient,
  router,
}: {
  client: ApiClient;
  queryClient: QueryClient;
  router: AnyRouter;
}) {
  return (
    <MantineProvider theme={theme}>
      <Notifications position="top-right" limit={4} />
      <QueryClientProvider client={queryClient}>
        <ApiProvider client={client}>
          <AuthProvider>
            <ConfirmProvider>
              <RouterProvider router={router} />
            </ConfirmProvider>
          </AuthProvider>
        </ApiProvider>
      </QueryClientProvider>
    </MantineProvider>
  );
}
