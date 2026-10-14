import { z } from 'zod';

/** Default HTTP port for connector-runner. */
export const DEFAULT_PORT = 4100;
/** Default gRPC port for the Executor service. */
export const DEFAULT_GRPC_PORT = 4121;
/** Default egress proxy URL. */
export const DEFAULT_EGRESS_PROXY_URL = 'http://127.0.0.1:4130';

/** Environment schema for connector-runner. */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  GRPC_PORT: z.coerce.number().int().min(0).default(DEFAULT_GRPC_PORT),
  EGRESS_PROXY_URL: z.string().url().default(DEFAULT_EGRESS_PROXY_URL),
  LOG_LEVEL: z.string().default('info'),
});

/** Parsed connector-runner configuration. */
export type Config = z.output<typeof configSchema>;
