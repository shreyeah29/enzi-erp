import { defineConfig, devices } from '@playwright/test';
import { API_ENV, API_ORIGIN, type AppName, appUrl, PORTS, ROOT } from './env.js';

const CI = !!process.env.CI;
/** Reuse already-built apps (`vite build` output in apps/<app>/dist), e.g. when iterating on a spec. */
const skipBuild = process.env.E2E_SKIP_BUILD === '1';

const app = (name: AppName) => {
  const pkg = `@enzi/${name}`;
  const build = skipBuild ? '' : `pnpm --filter ${pkg} exec vite build --logLevel warn && `;
  return {
    command: `${build}pnpm --filter ${pkg} exec vite preview --port ${PORTS[name]} --strictPort`,
    url: appUrl(name),
    cwd: ROOT,
    env: { API_ORIGIN },
    reuseExistingServer: !CI,
    timeout: 240_000,
    stdout: 'ignore' as const,
    stderr: 'pipe' as const,
  };
};

/**
 * Golden workflows (spec §6, §15 "End-to-end") and accessibility checks (§15 "Accessibility") across the four apps.
 * The API runs from its build against the e2e database; the apps run as production builds under `vite preview`,
 * which proxies /api to the API (one origin in the browser, as deployed). See e2e/README.md.
 */
export default defineConfig({
  testDir: './specs',
  outputDir: './.data/results',
  // One worker: the specs share one API process and its job scheduler; serial runs keep timings predictable.
  workers: 1,
  fullyParallel: false,
  forbidOnly: CI,
  // No retries: a spec that needs a retry to pass is a broken spec.
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never', outputFolder: './.data/report' }]],
  globalSetup: './global-setup.ts',
  use: {
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: [
    {
      // Migrate (idempotent), build and start the API with jobs and the outbox in the same process.
      command: 'node tools/migrate.mjs up && pnpm --filter @enzi/api build && node apps/api/dist/main.js',
      url: `${API_ORIGIN}/api/v1/health`,
      cwd: ROOT,
      env: API_ENV,
      reuseExistingServer: !CI,
      timeout: 240_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    app('backoffice'),
    app('field'),
    app('store'),
    app('storefront'),
  ],
});
