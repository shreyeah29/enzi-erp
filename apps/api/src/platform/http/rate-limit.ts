import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ENV, type Env } from '../config/env.js';
import { AppError } from '../errors/app-error.js';
import { PUBLIC_KEY } from '../iam/permissions.decorator.js';

interface Rule {
  /** Counter name; the key is `${name}:${by(req)}`. */
  name: string;
  limit: number;
  windowMs: number;
  by: (req: Req) => string | undefined;
}
interface Route {
  method: string;
  path: RegExp;
  rules: Rule[];
}
interface Req {
  method: string;
  originalUrl?: string;
  url: string;
  ip?: string;
  body?: unknown;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const ip = (r: Req) => r.ip ?? 'unknown';
const email = (r: Req) => {
  const e = (r.body as { email?: unknown } | undefined)?.email;
  return typeof e === 'string' ? e.trim().toLowerCase() : undefined;
};

/**
 * Per-route limits for unauthenticated and abuse-prone endpoints (SECURITY_REVIEW H3). Paths are relative to
 * /api/v1. Staff routes behind a bearer token have no per-IP limit: whole stores share one public IP.
 */
const ROUTES: Route[] = [
  {
    method: 'POST',
    path: /^\/auth\/login$/,
    rules: [
      { name: 'login-ip', limit: 10, windowMs: MIN, by: ip },
      { name: 'login-email', limit: 5, windowMs: MIN, by: email },
    ],
  },
  {
    method: 'POST',
    path: /^\/(auth|commerce\/auth)\/refresh$/,
    rules: [{ name: 'refresh-ip', limit: 30, windowMs: MIN, by: ip }],
  },
  {
    method: 'POST',
    path: /^\/auth\/mfa\/confirm$/,
    rules: [{ name: 'mfa-ip', limit: 10, windowMs: MIN, by: ip }],
  },
  {
    method: 'POST',
    path: /^\/commerce\/(auth\/otp\/request|membership\/otp)$/,
    rules: [
      { name: 'otp-req-ip-min', limit: 3, windowMs: MIN, by: ip },
      { name: 'otp-req-ip-hour', limit: 10, windowMs: HOUR, by: ip },
    ],
  },
  {
    method: 'POST',
    path: /^\/commerce\/(auth\/otp\/verify|membership\/otp\/verify)$/,
    rules: [{ name: 'otp-verify-ip', limit: 10, windowMs: MIN, by: ip }],
  },
  {
    method: 'POST',
    path: /^\/commerce\/checkout$/,
    rules: [{ name: 'checkout-ip', limit: 20, windowMs: MIN, by: ip }],
  },
  {
    method: 'POST',
    path: /^\/webhooks\//,
    rules: [{ name: 'webhook-ip', limit: 300, windowMs: MIN, by: ip }],
  },
];
/** Any other @Public route. */
const PUBLIC_DEFAULT: Rule = { name: 'public-ip', limit: 120, windowMs: MIN, by: ip };

/**
 * Fixed-window counters in process memory. One API instance per counter set: behind several instances the effective
 * limit is N times higher, so production should also rate-limit at the WAF (see GO_LIVE_CHECKLIST).
 */
@Injectable()
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  /** Off in tests by default (every test user logs in); RATE_LIMIT_ENABLED overrides. */
  enabled: boolean;

  constructor(@Inject(ENV) env: Env) {
    this.enabled = env.RATE_LIMIT_ENABLED ?? env.NODE_ENV !== 'test';
  }

  /** Count one hit; returns the seconds to wait when the limit is exceeded. */
  hit(key: string, limit: number, windowMs: number, now = Date.now()): number | null {
    const h = this.hits.get(key);
    if (!h || h.resetAt <= now) {
      if (this.hits.size > 50_000) this.sweep(now);
      this.hits.set(key, { count: 1, resetAt: now + windowMs });
      return null;
    }
    h.count++;
    return h.count > limit ? Math.ceil((h.resetAt - now) / 1000) : null;
  }

  reset() {
    this.hits.clear();
  }

  private sweep(now: number) {
    for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
  }
}

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (!this.limiter.enabled || context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest<Req>();
    const path = (req.originalUrl ?? req.url).split('?')[0]!.replace(/^\/api\/v1/, '');
    const route = ROUTES.find((r) => r.method === req.method && r.path.test(path));
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    const rules = route?.rules ?? (isPublic ? [PUBLIC_DEFAULT] : []);
    for (const rule of rules) {
      const k = rule.by(req);
      if (k === undefined) continue;
      const wait = this.limiter.hit(`${rule.name}:${k}`, rule.limit, rule.windowMs);
      if (wait !== null)
        throw new AppError(429, 'RATE_LIMITED', 'Too many requests, try again later', {
          retryAfterSeconds: wait,
        });
    }
    return true;
  }
}
