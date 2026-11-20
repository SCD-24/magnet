import { z } from 'zod';

/** Default HTTP port for tool-mcp-registry. */
export const DEFAULT_PORT = 4070;

/** Default gRPC port serving guard.v1.ToolRisk. */
export const DEFAULT_GRPC_PORT = 4111;

/** Default pause between MCP server refresh sweeps: one hour. */
export const DEFAULT_MCP_REFRESH_INTERVAL_MS = 3_600_000;

const TLS_KEYS = ['GRPC_TLS_CERT', 'GRPC_TLS_KEY', 'GRPC_TLS_CA'] as const;

/** Environment schema for tool-mcp-registry. */
export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    GRPC_PORT: z.coerce.number().int().min(0).default(DEFAULT_GRPC_PORT),
    DATABASE_URL: z.string().optional(),
    // Policy Guard endpoint (IntrospectMcpServer); unset -> MCP RPCs fail Unavailable.
    GUARD_URL: z.string().min(1).optional(),
    GRPC_TLS_CERT: z.string().min(1).optional(),
    GRPC_TLS_KEY: z.string().min(1).optional(),
    GRPC_TLS_CA: z.string().min(1).optional(),
    // Directory of operator-reviewed listed-connector JSON files; unset -> release data only.
    LISTED_CONNECTORS_DIR: z.string().min(1).optional(),
    // Pause between sweeps that re-introspect due MCP servers, in ms; 0 turns the loop off.
    MCP_REFRESH_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(0)
      .default(DEFAULT_MCP_REFRESH_INTERVAL_MS),
    // 'true' or '1' turns on native development: the registry then answers the roles of the
    // pull-request tools and the code hosts; off by default (unset, empty or anything else is off).
    NATIVE_DEVELOPMENT: z.preprocess(
      (v) => (typeof v === 'string' ? ['true', '1'].includes(v.trim().toLowerCase()) : v),
      z.boolean().optional(),
    ),
    LOG_LEVEL: z.string().default('info'),
  })
  .refine(
    (c) => {
      const set = TLS_KEYS.filter((k) => c[k] !== undefined).length;
      return set === 0 || set === TLS_KEYS.length;
    },
    { error: 'GRPC_TLS_CERT, GRPC_TLS_KEY and GRPC_TLS_CA must be set together' },
  );

/** Parsed tool-mcp-registry configuration. */
export type Config = z.output<typeof configSchema>;
