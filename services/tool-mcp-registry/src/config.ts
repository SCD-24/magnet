import { z } from 'zod';

export const DEFAULT_PORT = 4070;

export const DEFAULT_GRPC_PORT = 4111;

export const DEFAULT_MCP_REFRESH_INTERVAL_MS = 3_600_000;

const TLS_KEYS = ['GRPC_TLS_CERT', 'GRPC_TLS_KEY', 'GRPC_TLS_CA'] as const;

export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    GRPC_PORT: z.coerce.number().int().min(0).default(DEFAULT_GRPC_PORT),
    DATABASE_URL: z.string().optional(),
    GUARD_URL: z.string().min(1).optional(),
    GRPC_TLS_CERT: z.string().min(1).optional(),
    GRPC_TLS_KEY: z.string().min(1).optional(),
    GRPC_TLS_CA: z.string().min(1).optional(),
    LISTED_CONNECTORS_DIR: z.string().min(1).optional(),
    MCP_REFRESH_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(0)
      .default(DEFAULT_MCP_REFRESH_INTERVAL_MS),
    LOG_LEVEL: z.string().default('info'),
  })
  .refine(
    (c) => {
      const set = TLS_KEYS.filter((k) => c[k] !== undefined).length;
      return set === 0 || set === TLS_KEYS.length;
    },
    { error: 'GRPC_TLS_CERT, GRPC_TLS_KEY and GRPC_TLS_CA must be set together' },
  );

export type Config = z.output<typeof configSchema>;
