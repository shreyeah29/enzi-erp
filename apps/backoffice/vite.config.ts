import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Dev server proxies /api to the local API so the browser sees one origin (no CORS in development).
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': process.env.API_ORIGIN ?? 'http://localhost:3000' } },
  test: { environment: 'jsdom', include: ['src/**/*.test.tsx'] },
});
