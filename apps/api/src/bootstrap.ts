import 'reflect-metadata';
import { type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { ENV, type Env } from './platform/config/env.js';
import { Scheduler } from './platform/jobs/scheduler.js';

/** All routes live under /api/v1 (spec §8.1). */
export async function createApp(opts: { startWorker?: boolean } = {}): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule, {
    logger: process.env.NODE_ENV === 'test' ? ['error'] : ['error', 'warn', 'log'],
  });
  app.setGlobalPrefix('api/v1');
  app.enableShutdownHooks();
  app.enableCors({ origin: false });
  const env = app.get<Env>(ENV);
  if (opts.startWorker ?? env.PROCESS_ROLE !== 'api') {
    await app.init();
    app.get(Scheduler).start();
  }
  return app;
}
