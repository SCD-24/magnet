import { z } from 'zod';

/** Default HTTP port for event-ingestion. */
export const DEFAULT_PORT = 4010;

/** Environment schema for event-ingestion. */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  LOG_LEVEL: z.string().default('info'),
});

/** Parsed event-ingestion configuration. */
export type Config = z.output<typeof configSchema>;
