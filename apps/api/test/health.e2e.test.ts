import type { INestApplication } from '@nestjs/common';
import { HealthResponse } from '@enzi/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/bootstrap.js';

const DB = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

describe.skipIf(!DB)('GET /api/v1/health (needs a migrated database)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    process.env.DATABASE_URL = DB;
    app = await createApp();
    await app.init();
  });
  afterAll(async () => {
    await app?.close();
  });

  it('returns a contract-valid healthy response', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health').expect(200);
    const body = HealthResponse.parse(res.body);
    expect(body.status).toBe('ok');
    expect(body.checks.database.status).toBe('up');
    expect(body.checks.database.schemaVersion).toMatch(/^\d{4}$/);
  });
});

describe('GET /api/v1/health with the database unreachable', () => {
  let app: INestApplication;

  beforeAll(async () => {
    process.env.DATABASE_URL = 'postgres://nobody:nothing@127.0.0.1:1/none';
    app = await createApp();
    await app.init();
  });
  afterAll(async () => {
    await app?.close();
    if (DB) process.env.DATABASE_URL = DB;
  });

  it('reports degraded with HTTP 503', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health').expect(503);
    const body = HealthResponse.parse(res.body);
    expect(body.status).toBe('degraded');
    expect(body.checks.database.status).toBe('down');
  });
});
