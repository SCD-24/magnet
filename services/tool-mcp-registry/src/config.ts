import { z } from 'zod';

/** Default HTTP port for tool-mcp-registry. */
export const DEFAULT_PORT = 4070;

/** Environment schema for tool-mcp-registry. */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  LOG_LEVEL: z.string().default('info'),
});

/** Parsed tool-mcp-registry configuration. */
export type Config = z.output<typeof configSchema>;
