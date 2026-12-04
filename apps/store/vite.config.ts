import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const api = process.env.API_ORIGIN ?? 'http://localhost:3000';

// Dev server proxies /api to the local API so the browser sees one origin (no CORS in development).
export default defineConfig({
  plugins: [react()],
  server: { port: 5175, proxy: { '/api': api } },
  preview: { port: 4175, proxy: { '/api': api } },
  build: {
    rollupOptions: {
      output: {
        // Vendor code in stable, cacheable chunks.
        manualChunks: (id: string) => {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('@mantine')) return 'mantine';
          if (id.includes('@tanstack')) return 'tanstack';
          if (id.includes('@tabler')) return 'icons';
          if (id.includes('react')) return 'react';
          return 'vendor';
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test/setup.ts'],
  },
});
