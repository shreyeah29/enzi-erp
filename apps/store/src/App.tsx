import { createTheme, MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type AnyRouter, RouterProvider } from '@tanstack/react-router';
import { ApiProvider } from './api/ApiProvider.js';
import type { ApiClient } from './api/client.js';
import { AuthProvider } from './auth/AuthProvider.js';
import { ConnectivityProvider } from './connectivity/ConnectivityProvider.js';
import { DeviceProvider } from './device/DeviceProvider.js';

/** Touch-first defaults for the till and handheld: inputs and buttons tall enough for a finger (§12.1, ≥ 44 px). */
export const theme = createTheme({
  primaryColor: 'cyan',
  defaultRadius: 'md',
  fontFamily: 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  components: {
    TextInput: { defaultProps: { size: 'md' } },
    NumberInput: { defaultProps: { size: 'md' } },
    Select: { defaultProps: { size: 'md' } },
    PasswordInput: { defaultProps: { size: 'md' } },
    Button: { defaultProps: { size: 'md' } },
  },
});

export function App({
  client,
  queryClient,
  router,
  pingIntervalMs,
  mantineEnv,
}: {
  client: ApiClient;
  queryClient: QueryClient;
  router: AnyRouter;
  pingIntervalMs?: number;
  /**
   * Tests pass `test`: Mantine then skips transitions and the popover "hide when the target is detached" check, which
   * in jsdom (every element measures 0×0) hides an open menu as soon as its position is computed.
   */
  mantineEnv?: 'default' | 'test';
}) {
  return (
    <MantineProvider theme={theme} {...(mantineEnv ? { env: mantineEnv } : {})}>
      <Notifications position="top-center" limit={3} />
      <QueryClientProvider client={queryClient}>
        <ApiProvider client={client}>
          <ConnectivityProvider {...(pingIntervalMs ? { pingIntervalMs } : {})}>
            <DeviceProvider>
              <AuthProvider>
                <RouterProvider router={router} />
              </AuthProvider>
            </DeviceProvider>
          </ConnectivityProvider>
        </ApiProvider>
      </QueryClientProvider>
    </MantineProvider>
  );
}
