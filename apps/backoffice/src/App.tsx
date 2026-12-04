import { SystemStatus } from './SystemStatus.js';

export function App() {
  return (
    <main
      style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 640, margin: '3rem auto', padding: '0 1rem' }}
    >
      <h1>ENZI Back Office</h1>
      <p>Milestone M0 shell. Modules arrive from M1 onwards.</p>
      <SystemStatus />
    </main>
  );
}
