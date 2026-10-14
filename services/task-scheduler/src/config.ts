import { z } from 'zod';

/** Default HTTP port for task-scheduler. */
export const DEFAULT_PORT = 4050;

/** Environment schema for task-scheduler. */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  LOG_LEVEL: z.string().default('info'),
});

/** Parsed task-scheduler configuration. */
export type Config = z.output<typeof configSchema>;
