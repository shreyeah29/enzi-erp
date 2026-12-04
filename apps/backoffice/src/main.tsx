import '@mantine/core/styles.css';
import '@mantine/notifications/styles.css';
import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiClient } from './api/client.js';
import { BrowserTokenStore } from './api/tokens.js';
import { App } from './App.js';
import { createQueryClient } from './queryClient.js';
import { createAppRouter } from './router.js';

const root = document.getElementById('root');
if (!root) throw new Error('#root missing');

const client = new ApiClient({ tokens: new BrowserTokenStore() });
const queryClient = createQueryClient();
const router = createAppRouter();

createRoot(root).render(
  <StrictMode>
    <App client={client} queryClient={queryClient} router={router} />
  </StrictMode>,
);
