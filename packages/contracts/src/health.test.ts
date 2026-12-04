import { describe, expect, it } from 'vitest';
import { HealthResponse } from './health.js';

describe('HealthResponse contract', () => {
  it('accepts a healthy response', () => {
    const r = HealthResponse.safeParse({
      status: 'ok',
      service: 'enzi-api',
      version: '0.0.0',
      time: new Date().toISOString(),
      checks: { database: { status: 'up', latencyMs: 2, schemaVersion: '0001' } },
    });
    expect(r.success).toBe(true);
  });

  it('rejects an unknown status', () => {
    const r = HealthResponse.safeParse({
      status: 'meh',
      service: 'enzi-api',
      version: 'x',
      time: 'x',
      checks: {},
    });
    expect(r.success).toBe(false);
  });
});
