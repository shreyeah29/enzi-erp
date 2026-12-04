import type { INestApplication } from '@nestjs/common';
import type { Env } from '../config/env.js';

interface Res {
  setHeader(k: string, v: string): void;
  removeHeader(k: string): void;
}

/**
 * Security headers for a JSON API (SECURITY_REVIEW M1), the helmet defaults that matter here without the dependency.
 * The API serves no HTML, so its CSP simply forbids everything; HSTS tells browsers to use HTTPS only.
 */
export function securityHeaders(_req: unknown, res: Res, next: () => void) {
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.removeHeader('X-Powered-By');
  next();
}

/** Express `trust proxy` from TRUST_PROXY: "false", "true", a hop count, or subnets / names (H3). */
export function trustProxyValue(v: string): boolean | number | string {
  if (v === 'false' || v === '') return false;
  if (v === 'true') return true;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

/** Bound adapters that only fake or stand in for a real provider. */
export interface SandboxAdapter {
  name: string;
  token: unknown;
  isSandbox: (instance: unknown) => boolean;
}

/**
 * Refuse to run in production with sandbox adapters bound (fake payment gateway, fake courier, local disk storage,
 * pass-through virus scan, log-only messaging), unless ALLOW_SANDBOX_ADAPTERS=true (SECURITY_REVIEW M8).
 */
export function assertNoSandboxAdapters(app: INestApplication, env: Env, adapters: SandboxAdapter[]) {
  if (env.NODE_ENV !== 'production' || env.ALLOW_SANDBOX_ADAPTERS) return;
  const bound = adapters.filter((a) => {
    try {
      return a.isSandbox(app.get(a.token as string, { strict: false }));
    } catch {
      return false;
    }
  });
  if (bound.length)
    throw new Error(
      `Refusing to start in production with sandbox adapters bound: ${bound.map((a) => a.name).join(', ')}. ` +
        'Bind real providers, or set ALLOW_SANDBOX_ADAPTERS=true for a sandbox deployment.',
    );
}
