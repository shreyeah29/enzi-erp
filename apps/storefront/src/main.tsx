import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, createQueryClient } from './App.js';
import { CommerceClient, forgetStoredCustomerToken, MemoryTokenStore } from './api/client.js';
import { createAppRouter } from './router.js';

const root = document.getElementById('root');
if (!root) throw new Error('#root missing');

forgetStoredCustomerToken();
const client = new CommerceClient({ tokens: new MemoryTokenStore() });

createRoot(root).render(
  <StrictMode>
    <App client={client} queryClient={createQueryClient()} router={createAppRouter()} />
  </StrictMode>,
);
