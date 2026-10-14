import { z } from 'zod';

/** Default HTTP port for connector-runner. */
export const DEFAULT_PORT = 4100;

/** Environment schema for connector-runner. */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  LOG_LEVEL: z.string().default('info'),
});

/** Parsed connector-runner configuration. */
export type Config = z.output<typeof configSchema>;
