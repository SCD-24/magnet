import { z } from 'zod';

/** Default HTTP port for channel-gateway. */
export const DEFAULT_PORT = 4020;

/** Environment schema for channel-gateway. */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  LOG_LEVEL: z.string().default('info'),
});

/** Parsed channel-gateway configuration. */
export type Config = z.output<typeof configSchema>;
