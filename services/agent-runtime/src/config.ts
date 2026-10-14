import { z } from 'zod';

/** Default HTTP port for agent-runtime. */
export const DEFAULT_PORT = 4030;

const RUNTIME_KEYS = ['DATABASE_URL', 'REGISTRY_URL', 'MEMORY_ENGINE_URL'] as const;

/** Environment schema for agent-runtime. */
export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    LOG_LEVEL: z.string().default('info'),
    NODE_ENV: z.string().optional(),
    TEMPORAL_ADDRESS: z.string().default('localhost:7233'),
    TEMPORAL_NAMESPACE: z.string().default('default'),
    DATABASE_URL: z.string().min(1).optional(),
    REGISTRY_URL: z.string().min(1).optional(),
    MEMORY_ENGINE_URL: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.NODE_ENV !== 'production') return;
    for (const key of RUNTIME_KEYS) {
      if (value[key] === undefined) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'required in production' });
      }
    }
  });

/** Parsed agent-runtime configuration. */
export type Config = z.output<typeof configSchema>;
