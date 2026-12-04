import { z } from 'zod';

/** GET /api/v1/health (spec §7.11 uptime checks). */
export const HealthResponse = z.object({
  status: z.enum(['ok', 'degraded']),
  service: z.literal('enzi-api'),
  version: z.string(),
  time: z.iso.datetime(),
  checks: z.object({
    database: z.object({
      status: z.enum(['up', 'down']),
      latencyMs: z.number().nonnegative().optional(),
      schemaVersion: z.string().nullable().optional(),
    }),
  }),
});
export type HealthResponse = z.infer<typeof HealthResponse>;
