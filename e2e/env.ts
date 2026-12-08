/**
 * Shared settings of the e2e run: the API under test, the four apps, and the development-only secrets the API and
 * the seed share (tokens and webhook signatures issued by one must verify on the other). Never production values.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const E2E_DIR = fileURLToPath(new URL('.', import.meta.url));
export const ROOT = resolve(E2E_DIR, '..');

export const DATABASE_URL =
  process.env.E2E_DATABASE_URL ?? 'postgres://enzi:enzi_dev_pw@localhost:5432/enzi_e2e';
export const API_PORT = Number(process.env.E2E_API_PORT ?? 3200);
export const API_ORIGIN = `http://127.0.0.1:${API_PORT}`;

/** Ports of `vite preview` for each app (the apps' own defaults are 4173–4176; these avoid clashing with them). */
export const PORTS = { backoffice: 4273, field: 4274, store: 4275, storefront: 4276 } as const;
export type AppName = keyof typeof PORTS;
export const appUrl = (a: AppName) => `http://localhost:${PORTS[a]}`;

/** Development-only secrets, the same in the API process and the seed. */
export const API_ENV = {
  NODE_ENV: 'test',
  PROCESS_ROLE: 'all', // HTTP + jobs + outbox in one process, so events flow while the specs run
  API_PORT: String(API_PORT),
  DATABASE_URL,
  JWT_SECRET: 'dev-e2e-jwt-secret-0123456789abcdef0123456789',
  DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  FILE_STORAGE_DIR: resolve(E2E_DIR, '.data/files'),
  PUBLIC_BASE_URL: API_ORIGIN,
  // Staff tokens from the seed outlive a full run.
  ACCESS_TOKEN_TTL_SECONDS: String(4 * 3600),
};

export const FIXTURE_PATH = resolve(E2E_DIR, '.data/fixture.json');
