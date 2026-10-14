import { z } from 'zod';

/** Default HTTP port for agent-worker. */
export const DEFAULT_PORT = 4040;

/** Environment keys for the Guard connection (URL plus mTLS material). */
const GUARD_KEYS = ['GUARD_URL', 'GUARD_TLS_CERT', 'GUARD_TLS_KEY', 'GUARD_TLS_CA'] as const;

/** Environment schema for agent-worker. */
export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    LOG_LEVEL: z.string().default('info'),
    NODE_ENV: z.string().optional(),
    TEMPORAL_ADDRESS: z.string().default('localhost:7233'),
    TEMPORAL_NAMESPACE: z.string().default('default'),
    DATABASE_URL: z.string().min(1).optional(),
    MODEL_GATEWAY_URL: z.string().min(1).optional(),
    GUARD_URL: z.string().min(1).optional(),
    GUARD_TLS_CERT: z.string().min(1).optional(),
    GUARD_TLS_KEY: z.string().min(1).optional(),
    GUARD_TLS_CA: z.string().min(1).optional(),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.NODE_ENV !== 'production') return;
    for (const key of ['DATABASE_URL', 'MODEL_GATEWAY_URL'] as const) {
      if (cfg[key] === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: 'required in production',
        });
      }
    }
  })
  .refine(
    (env) => {
      const set = GUARD_KEYS.filter((key) => env[key] !== undefined).length;
      return set === 0 || set === GUARD_KEYS.length;
    },
    {
      message:
        'GUARD_URL, GUARD_TLS_CERT, GUARD_TLS_KEY and GUARD_TLS_CA must be set together or not at all',
    },
  );

/** Parsed agent-worker configuration. */
export type Config = z.output<typeof configSchema>;
