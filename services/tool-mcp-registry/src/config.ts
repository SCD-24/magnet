import { z } from 'zod';

/** Default HTTP port for tool-mcp-registry. */
export const DEFAULT_PORT = 4070;

/** Default gRPC port serving guard.v1.ToolRisk. */
export const DEFAULT_GRPC_PORT = 4111;

/** Environment schema for tool-mcp-registry. */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  GRPC_PORT: z.coerce.number().int().min(0).default(DEFAULT_GRPC_PORT),
  DATABASE_URL: z.string().optional(),
  LOG_LEVEL: z.string().default('info'),
});

/** Parsed tool-mcp-registry configuration. */
export type Config = z.output<typeof configSchema>;
