import { z } from 'zod';

/** Default HTTP port for agent-registry. */
export const DEFAULT_PORT = 4060;

/** Default gRPC port for agent-registry. */
export const DEFAULT_GRPC_PORT = 4101;

/** Environment schema for agent-registry. */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  GRPC_PORT: z.coerce.number().int().min(0).default(DEFAULT_GRPC_PORT),
  DATABASE_URL: z.string().optional(),
  LOG_LEVEL: z.string().default('info'),
});

/** Parsed agent-registry configuration. */
export type Config = z.output<typeof configSchema>;
