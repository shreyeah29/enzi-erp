import 'reflect-metadata';
import { type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { COURIER, FakeCourier, FakePaymentGateway, PAYMENT_GATEWAY } from './modules/oms/ports.js';
import { ENV, type Env } from './platform/config/env.js';
import { PassThroughVirusScan, VIRUS_SCAN } from './platform/doc/file-checks.js';
import { LocalDiskStorage, OBJECT_STORAGE } from './platform/doc/storage.js';
import { assertNoSandboxAdapters, securityHeaders, trustProxyValue } from './platform/http/security.js';
import { Scheduler } from './platform/jobs/scheduler.js';

/** All routes live under /api/v1 (spec §8.1). */
export async function createApp(opts: { startWorker?: boolean } = {}): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule, {
    logger: process.env.NODE_ENV === 'test' ? ['error'] : ['error', 'warn', 'log'],
    rawBody: true, // webhook signatures cover the exact bytes received (SECURITY_REVIEW M8)
  });
  const env = app.get<Env>(ENV);
  assertNoSandboxAdapters(app, env, [
    { name: 'FakePaymentGateway', token: PAYMENT_GATEWAY, isSandbox: (x) => x instanceof FakePaymentGateway },
    { name: 'FakeCourier', token: COURIER, isSandbox: (x) => x instanceof FakeCourier },
    { name: 'LocalDiskStorage', token: OBJECT_STORAGE, isSandbox: (x) => x instanceof LocalDiskStorage },
    { name: 'PassThroughVirusScan', token: VIRUS_SCAN, isSandbox: (x) => x instanceof PassThroughVirusScan },
    // Only log / stub messaging adapters exist until OD-25 is decided.
    { name: 'messaging (log/stub)', token: ENV, isSandbox: () => true },
  ]);
  const http = app.getHttpAdapter().getInstance() as { set(k: string, v: unknown): void };
  http.set('trust proxy', trustProxyValue(env.TRUST_PROXY)); // req.ip = the client, for rate limits (H3)
  app.use(securityHeaders);
  app.setGlobalPrefix('api/v1');
  app.enableShutdownHooks();
  app.enableCors({ origin: false });
  if (opts.startWorker ?? env.PROCESS_ROLE !== 'api') {
    await app.init();
    app.get(Scheduler).start();
  }
  return app;
}
