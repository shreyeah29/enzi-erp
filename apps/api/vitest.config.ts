import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

/** Test files that change global settings (for example the loyalty programme rule) run alone, after the rest. */
// security.e2e runs last: it toggles the rate limiter and checks guards on documents the module tests posted.
const SERIAL = ['test/crm.e2e.test.ts', 'test/data-integrity.e2e.test.ts', 'test/security.e2e.test.ts'];

// SWC keeps decorator metadata, which NestJS dependency injection needs (esbuild drops it).
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    setupFiles: ['test/support/setup-env.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    projects: [
      {
        extends: true,
        test: {
          name: 'parallel',
          include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
          exclude: SERIAL,
          fileParallelism: true,
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: { name: 'serial', include: SERIAL, fileParallelism: false, sequence: { groupOrder: 1 } },
      },
    ],
  },
});
