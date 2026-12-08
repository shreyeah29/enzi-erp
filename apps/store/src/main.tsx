import '@mantine/core/styles.css';
import '@mantine/notifications/styles.css';
import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiClient } from './api/client.js';
import { forgetStoredRefreshToken, MemoryTokenStore } from './api/tokens.js';
import { App } from './App.js';
import { deviceToken } from './device/deviceStore.js';
import { createQueryClient } from './queryClient.js';
import { createAppRouter } from './router.js';

const root = document.getElementById('root');
if (!root) throw new Error('#root missing');

forgetStoredRefreshToken();
const client = new ApiClient({ tokens: new MemoryTokenStore(), deviceToken });
const queryClient = createQueryClient();
const router = createAppRouter();

createRoot(root).render(
  <StrictMode>
    <App client={client} queryClient={queryClient} router={router} />
  </StrictMode>,
);

// App-shell service worker (public/sw.js): production builds only, so development always loads fresh code.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .catch((e: unknown) => console.warn('Service worker not registered', e));
  });
}
