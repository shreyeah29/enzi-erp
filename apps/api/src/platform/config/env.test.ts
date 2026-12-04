import { describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';

const base = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  JWT_SECRET: 'x'.repeat(32),
  DATA_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
};
const DEV_KEY = 'ZGV2LWxvY2FsLWRhdGEta2V5LTMyLWJ5dGVzLW9rISE='; // .env.example

describe('loadEnv', () => {
  it('applies defaults', () => {
    const env = loadEnv(base);
    expect(env.API_PORT).toBe(3000);
    expect(env.PROCESS_ROLE).toBe('all');
    expect(env.ALLOW_SANDBOX_ADAPTERS).toBe(false);
  });

  it('fails fast without DATABASE_URL', () => {
    expect(() => loadEnv({ ...base, DATABASE_URL: undefined })).toThrow(/DATABASE_URL/);
  });

  it('rejects a short encryption key', () => {
    expect(() => loadEnv({ ...base, DATA_ENCRYPTION_KEY: 'abc' })).toThrow(/DATA_ENCRYPTION_KEY/);
  });

  it('refuses development secrets in production', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', JWT_SECRET: 'dev-' + 'x'.repeat(32) })).toThrow();
  });

  it('refuses the .env.example data key in staging and production (M10)', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'staging', DATA_ENCRYPTION_KEY: DEV_KEY })).toThrow(
      /DATA_ENCRYPTION_KEY is a development value/,
    );
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', DATA_ENCRYPTION_KEY: DEV_KEY })).toThrow();
    expect(loadEnv({ ...base, NODE_ENV: 'development', DATA_ENCRYPTION_KEY: DEV_KEY }).NODE_ENV).toBe(
      'development',
    );
  });

  it('validates the keyring and its current key id (M10)', () => {
    const k = Buffer.alloc(32, 2).toString('base64');
    expect(loadEnv({ ...base, DATA_ENCRYPTION_KEYS: `k1:${k}`, DATA_ENCRYPTION_KEY_ID: 'k1' })).toBeTruthy();
    expect(() => loadEnv({ ...base, DATA_ENCRYPTION_KEYS: `k1:${k}`, DATA_ENCRYPTION_KEY_ID: 'k2' })).toThrow(
      /DATA_ENCRYPTION_KEY_ID/,
    );
    expect(() =>
      loadEnv({ ...base, DATA_ENCRYPTION_KEYS: 'k1:short', DATA_ENCRYPTION_KEY_ID: 'k1' }),
    ).toThrow();
  });
});
