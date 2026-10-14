import { z } from 'zod';

/** Default HTTP port for agent-runtime. */
export const DEFAULT_PORT = 4030;

/** Environment schema for agent-runtime. */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  LOG_LEVEL: z.string().default('info'),
});

/** Parsed agent-runtime configuration. */
export type Config = z.output<typeof configSchema>;
