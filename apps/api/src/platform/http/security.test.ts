import type { INestApplication } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../config/env.js';
import { verifyWebhook, signWebhook } from './webhook-signature.js';
import { RateLimiter } from './rate-limit.js';
import { assertNoSandboxAdapters, trustProxyValue } from './security.js';

const base = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  JWT_SECRET: 'x'.repeat(32),
  DATA_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
};
class Fake {}
const app = { get: () => new Fake() } as unknown as INestApplication;
const adapters = [{ name: 'Fake', token: 'X', isSandbox: (x: unknown) => x instanceof Fake }];

describe('sandbox adapter guard (M8)', () => {
  it('refuses fake adapters in production unless explicitly allowed', () => {
    expect(() =>
      assertNoSandboxAdapters(app, loadEnv({ ...base, NODE_ENV: 'production' }), adapters),
    ).toThrow(/sandbox adapters bound: Fake/);
    expect(() =>
      assertNoSandboxAdapters(
        app,
        loadEnv({ ...base, NODE_ENV: 'production', ALLOW_SANDBOX_ADAPTERS: 'true' }),
        adapters,
      ),
    ).not.toThrow();
    expect(() =>
      assertNoSandboxAdapters(app, loadEnv({ ...base, NODE_ENV: 'staging' }), adapters),
    ).not.toThrow();
  });
});

describe('webhook signatures (M8)', () => {
  it('covers timestamp and body, with a 5-minute window', () => {
    const now = Date.now();
    const sig = signWebhook('s3cret', '{"a":1}', now);
    expect(verifyWebhook('s3cret', '{"a":1}', sig, now + 60_000)).toBe(true);
    expect(verifyWebhook('s3cret', '{"a":2}', sig, now)).toBe(false);
    expect(verifyWebhook('s3cret', '{"a":1}', sig, now + 301_000)).toBe(false);
    expect(verifyWebhook('other', '{"a":1}', sig, now)).toBe(false);
    expect(
      verifyWebhook('s3cret', '{"a":1}', sig.replace(/t=\d+/, `t=${Math.floor(now / 1000) + 5}`), now),
    ).toBe(false);
  });
});

describe('rate limiter (H3)', () => {
  it('counts per key in a fixed window', () => {
    const r = new RateLimiter(loadEnv({ ...base, RATE_LIMIT_ENABLED: 'true' }));
    expect(r.enabled).toBe(true);
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) expect(r.hit('k', 3, 60_000, t)).toBeNull();
    expect(r.hit('k', 3, 60_000, t + 1)).toBe(60);
    expect(r.hit('other', 3, 60_000, t + 1)).toBeNull();
    expect(r.hit('k', 3, 60_000, t + 60_000)).toBeNull(); // new window
    expect(new RateLimiter(loadEnv({ ...base, NODE_ENV: 'test' })).enabled).toBe(false);
  });

  it('parses TRUST_PROXY', () => {
    expect(trustProxyValue('false')).toBe(false);
    expect(trustProxyValue('1')).toBe(1);
    expect(trustProxyValue('loopback, 10.0.0.0/8')).toBe('loopback, 10.0.0.0/8');
  });
});
