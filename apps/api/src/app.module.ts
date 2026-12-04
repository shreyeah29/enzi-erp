import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ContextMiddleware } from './platform/context/context.middleware.js';
import { CoreModule } from './platform/core.module.js';
import { ProblemFilter } from './platform/errors/problem.filter.js';
import { HealthModule } from './platform/health/index.js';
import { IdempotencyInterceptor } from './platform/http/idempotency.interceptor.js';
import { RateLimitGuard, RateLimiter } from './platform/http/rate-limit.js';
import { AuthGuard } from './platform/iam/auth.guard.js';
import { PlatformModule } from './platform/platform.module.js';
import { BUSINESS_MODULES } from './modules/index.js';

@Module({
  imports: [CoreModule, PlatformModule, HealthModule, ...BUSINESS_MODULES],
  providers: [
    RateLimiter,
    // Rate limits run before authentication so unauthenticated floods are cut early (SECURITY_REVIEW H3).
    { provide: APP_GUARD, useClass: RateLimitGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_FILTER, useClass: ProblemFilter },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(ContextMiddleware).forRoutes('*path');
  }
}
