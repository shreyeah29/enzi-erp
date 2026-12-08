import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/** The CSP meta tag in index.html blocks Vite's inline HMR preamble, so the dev server drops it (build keeps it). */
const devWithoutCsp = {
  name: 'enzi-dev-without-csp',
  apply: 'serve' as const,
  transformIndexHtml: (html: string) =>
    html.replace(/\s*<meta http-equiv="Content-Security-Policy"[^>]*>/, ''),
};

const api = process.env.API_ORIGIN ?? 'http://localhost:3000';

// Dev server proxies /api to the local API so the browser sees one origin (no CORS in development).
// `vite preview` (production build, used by the e2e suite) proxies the same way.
export default defineConfig({
  plugins: [react(), devWithoutCsp],
  server: { port: 5173, proxy: { '/api': api } },
  preview: { port: 4173, proxy: { '/api': api } },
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
    testTimeout: 20_000,
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test/setup.ts'],
  },
});
