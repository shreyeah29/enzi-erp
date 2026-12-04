import { HealthResponse } from '@enzi/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness } from './support/harness.js';

describe('GET /api/v1/health', () => {
  const h = new Harness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  it('returns a contract-valid healthy response without authentication', async () => {
    const res = await h.http().get('/api/v1/health').expect(200);
    const body = HealthResponse.parse(res.body);
    expect(body.status).toBe('ok');
    expect(body.checks.database.schemaVersion).toMatch(/^\d{4}$/);
  });

  it('rejects unauthenticated admin calls with problem+json', async () => {
    const res = await h.http().get('/api/v1/admin/legal-entities').expect(401);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });
});

describe('GET /api/v1/health with the database unreachable', () => {
  const h = new Harness();
  const saved = process.env.DATABASE_URL;
  beforeAll(async () => {
    process.env.DATABASE_URL = 'postgres://nobody:nothing@127.0.0.1:1/none';
    await h.start();
  });
  afterAll(async () => {
    await h.stop();
    process.env.DATABASE_URL = saved;
  });

  it('reports degraded with HTTP 503', async () => {
    const res = await h.http().get('/api/v1/health').expect(503);
    expect(HealthResponse.parse(res.body).checks.database.status).toBe('down');
  });
});
