import { z } from 'zod';

/** Default HTTP port for agent-worker. */
export const DEFAULT_PORT = 4040;

/** Environment schema for agent-worker. */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  LOG_LEVEL: z.string().default('info'),
});

/** Parsed agent-worker configuration. */
export type Config = z.output<typeof configSchema>;
