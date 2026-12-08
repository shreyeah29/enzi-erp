import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

/** Values published in .env.example / test setup: refused in staging and production (SECURITY_REVIEW M10). */
const DEV_DATA_KEYS = new Set([
  'ZGV2LWxvY2FsLWRhdGEta2V5LTMyLWJ5dGVzLW9rISE=',
  Buffer.alloc(32, 7).toString('base64'),
]);

/** "kid:base64,kid2:base64" -> Map. Key ids: letters, digits, '-' and '_'. */
export function parseKeyring(v: string): Map<string, Buffer> {
  const m = new Map<string, Buffer>();
  for (const part of v
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)) {
    const i = part.indexOf(':');
    const kid = part.slice(0, i);
    const key = Buffer.from(part.slice(i + 1), 'base64');
    if (i < 1 || !/^[A-Za-z0-9_-]{1,32}$/.test(kid) || key.length !== 32)
      throw new Error('DATA_ENCRYPTION_KEYS: expected "kid:base64-of-32-bytes,..."');
    m.set(kid, key);
  }
  return m;
}

/** Environment is validated once at start-up; the process exits on invalid config (spec §7.10). */
const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  API_PORT: z.coerce.number().int().positive().default(3000),
  /** Migrations (tools/migrate.mjs) connect with this URL; it should be the schema owner role (enzi_owner). */
  DATABASE_URL: z.string().url(),
  /**
   * Optional runtime connection for the API and worker, as the restricted enzi_app role (db/roles/app-role.sql,
   * SECURITY_REVIEW M3). Falls back to DATABASE_URL (single-role local setup).
   */
  APP_DATABASE_URL: z.string().url().optional(),
  APP_VERSION: z.string().default('0.0.0-dev'),
  /** api = HTTP only; worker = jobs + outbox only; all = both (local development). */
  PROCESS_ROLE: z.enum(['api', 'worker', 'all']).default('all'),
  /** HS256 signing key for access tokens. At least 32 characters. */
  JWT_SECRET: z.string().min(32),
  /** base64 of 32 random bytes, used for RESTRICTED column encryption (spec §13.3). */
  DATA_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be base64 of exactly 32 bytes'),
  /**
   * Keyring for RESTRICTED columns (M10): "kid:base64,kid2:base64". New ciphertext uses DATA_ENCRYPTION_KEY_ID.
   * Unset: a single key "k0" = DATA_ENCRYPTION_KEY. DATA_ENCRYPTION_KEY stays required: it decrypts legacy v1
   * ciphertext and roots the customer phone blind index.
   */
  DATA_ENCRYPTION_KEYS: z.string().optional(),
  DATA_ENCRYPTION_KEY_ID: z.string().optional(),
  FILE_STORAGE_DIR: z.string().default('./.data/files'),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:3000'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_HOURS: z.coerce.number().int().positive().default(12),
  /** Storefront customer refresh token lifetime (spec §7.7: 30 days). */
  CUSTOMER_REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  /**
   * `Secure` flag on the refresh-token cookies (SECURITY_REVIEW M2). Default: on, except NODE_ENV development and
   * test. Set false only for local plain-http set-ups that are not on localhost.
   */
  AUTH_COOKIE_SECURE: bool.optional(),
  /** Messaging adapters per channel (spec §9.2 I4-I6, providers not chosen: OD-25). `log` never contacts anyone. */
  MSG_WHATSAPP_PROVIDER: z.enum(['log', 'bsp_stub']).default('log'),
  MSG_EMAIL_PROVIDER: z.enum(['log', 'api_stub']).default('log'),
  MSG_SMS_PROVIDER: z.enum(['log', 'api_stub']).default('log'),
  /** HMAC secret for delivery-status webhooks; derived from JWT_SECRET when unset. */
  MSG_WEBHOOK_SECRET: z.string().min(16).optional(),
  /** Express "trust proxy" (H3): false, true, a hop count, or a comma list of subnets / names (e.g. "loopback"). */
  TRUST_PROXY: z.string().default('false'),
  /** Rate limiting (H3). Default: on, except NODE_ENV=test. */
  RATE_LIMIT_ENABLED: bool.optional(),
  /** Allow fake / local adapters (payment, courier, storage, virus scan, log messaging) in production (M8). */
  ALLOW_SANDBOX_ADAPTERS: bool.default(false),
});
export type Env = z.infer<typeof Env>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = Env.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${issues}`);
  }
  const e = parsed.data;
  const live = e.NODE_ENV === 'production' || e.NODE_ENV === 'staging';
  if (live && e.JWT_SECRET.startsWith('dev-')) {
    throw new Error('Invalid environment: JWT_SECRET is a development value');
  }
  if (live && DEV_DATA_KEYS.has(e.DATA_ENCRYPTION_KEY)) {
    throw new Error('Invalid environment: DATA_ENCRYPTION_KEY is a development value');
  }
  if (e.DATA_ENCRYPTION_KEYS) {
    const ring = parseKeyring(e.DATA_ENCRYPTION_KEYS);
    if (!e.DATA_ENCRYPTION_KEY_ID || !ring.has(e.DATA_ENCRYPTION_KEY_ID))
      throw new Error('Invalid environment: DATA_ENCRYPTION_KEY_ID must name a key in DATA_ENCRYPTION_KEYS');
    if (live && [...ring.values()].some((k) => DEV_DATA_KEYS.has(k.toString('base64'))))
      throw new Error('Invalid environment: DATA_ENCRYPTION_KEYS holds a development value');
  }
  return e;
}

export const ENV = Symbol('ENV');
