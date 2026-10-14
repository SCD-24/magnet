import { z } from 'zod';

/** Default HTTP port for model-gateway. */
export const DEFAULT_PORT = 4090;

/** Environment schema for model-gateway. */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  LOG_LEVEL: z.string().default('info'),
});

/** Parsed model-gateway configuration. */
export type Config = z.output<typeof configSchema>;
