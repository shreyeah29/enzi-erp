import { z } from 'zod';

/** Environment is validated once at start-up; the process exits on invalid config (spec §7.10). */
const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  API_PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().url(),
  APP_VERSION: z.string().default('0.0.0-dev'),
  /** api = HTTP only; worker = jobs + outbox only; all = both (local development). */
  PROCESS_ROLE: z.enum(['api', 'worker', 'all']).default('all'),
  /** HS256 signing key for access tokens. At least 32 characters. */
  JWT_SECRET: z.string().min(32),
  /** base64 of 32 random bytes, used for RESTRICTED column encryption (spec §13.3). */
  DATA_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be base64 of exactly 32 bytes'),
  FILE_STORAGE_DIR: z.string().default('./.data/files'),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:3000'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_HOURS: z.coerce.number().int().positive().default(12),
  /** Messaging adapters per channel (spec §9.2 I4-I6, providers not chosen: OD-25). `log` never contacts anyone. */
  MSG_WHATSAPP_PROVIDER: z.enum(['log', 'bsp_stub']).default('log'),
  MSG_EMAIL_PROVIDER: z.enum(['log', 'api_stub']).default('log'),
  MSG_SMS_PROVIDER: z.enum(['log', 'api_stub']).default('log'),
  /** HMAC secret for delivery-status webhooks; derived from JWT_SECRET when unset. */
  MSG_WEBHOOK_SECRET: z.string().min(16).optional(),
});
export type Env = z.infer<typeof Env>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = Env.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${issues}`);
  }
  if (parsed.data.NODE_ENV === 'production' && parsed.data.JWT_SECRET.startsWith('dev-')) {
    throw new Error('Invalid environment: JWT_SECRET is a development value');
  }
  return parsed.data;
}

export const ENV = Symbol('ENV');
