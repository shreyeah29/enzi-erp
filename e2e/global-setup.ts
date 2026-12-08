import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { API_ENV, API_ORIGIN, E2E_DIR, FIXTURE_PATH, ROOT } from './env.js';

/**
 * Runs after the web servers are up (Playwright starts `webServer` first): seeds a fresh, uniquely tagged dataset
 * through the running API and writes e2e/.data/fixture.json for the specs.
 */
export default function globalSetup() {
  execFileSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', resolve(E2E_DIR, 'seed/seed.ts')],
    {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, ...API_ENV, E2E_API_URL: API_ORIGIN, E2E_FIXTURE: FIXTURE_PATH },
    },
  );
}
