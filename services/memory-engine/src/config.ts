import { z } from 'zod';

/** Default HTTP port for memory-engine. */
export const DEFAULT_PORT = 4080;

/** Environment schema for memory-engine. */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  LOG_LEVEL: z.string().default('info'),
});

/** Parsed memory-engine configuration. */
export type Config = z.output<typeof configSchema>;
