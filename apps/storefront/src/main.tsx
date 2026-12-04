import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, createQueryClient } from './App.js';
import { browserTokenStore, CommerceClient } from './api/client.js';
import { createAppRouter } from './router.js';

const root = document.getElementById('root');
if (!root) throw new Error('#root missing');

const client = new CommerceClient({ tokens: browserTokenStore });

createRoot(root).render(
  <StrictMode>
    <App client={client} queryClient={createQueryClient()} router={createAppRouter()} />
  </StrictMode>,
);
