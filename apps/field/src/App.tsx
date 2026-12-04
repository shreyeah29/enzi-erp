import { createTheme, MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type AnyRouter, RouterProvider } from '@tanstack/react-router';
import { ApiProvider } from './api/ApiProvider.js';
import type { ApiClient } from './api/client.js';
import { AuthProvider } from './auth/AuthProvider.js';

/** Phone-first defaults: inputs and buttons tall enough for a thumb (spec §12.1, touch targets >= 44 px). */
export const theme = createTheme({
  primaryColor: 'indigo',
  defaultRadius: 'md',
  fontFamily: 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  components: {
    TextInput: { defaultProps: { size: 'md' } },
    Textarea: { defaultProps: { size: 'md' } },
    NativeSelect: { defaultProps: { size: 'md' } },
    PasswordInput: { defaultProps: { size: 'md' } },
    Button: { defaultProps: { size: 'md' } },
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
      <Notifications position="top-center" limit={3} />
      <QueryClientProvider client={queryClient}>
        <ApiProvider client={client}>
          <AuthProvider>
            <RouterProvider router={router} />
          </AuthProvider>
        </ApiProvider>
      </QueryClientProvider>
    </MantineProvider>
  );
}
