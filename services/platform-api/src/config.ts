import { z } from 'zod';

/** Default HTTP port for platform-api. */
export const DEFAULT_PORT = 4000;

/** Environment schema for platform-api. */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  LOG_LEVEL: z.string().default('info'),
});

/** Parsed platform-api configuration. */
export type Config = z.output<typeof configSchema>;
