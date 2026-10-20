import { z } from 'zod';

/** Default HTTP port for connector-runner. */
export const DEFAULT_PORT = 4100;
/** Default gRPC port for the Executor service. */
export const DEFAULT_GRPC_PORT = 4121;
/** Default egress proxy URL (egress-proxy PORT_PROXY default). */
export const DEFAULT_EGRESS_PROXY_URL = 'http://127.0.0.1:4212';

/** Default tool_id mapped to the HTTP connector. */
export const DEFAULT_HTTP_TOOL_IDS = 'http';

/** Supported WEB_SEARCH_PROVIDER values (unset or empty disables web_search). */
export const SEARCH_PROVIDERS = ['brave'] as const;

const TLS_KEYS = ['GRPC_TLS_CERT', 'GRPC_TLS_KEY', 'GRPC_TLS_CA'] as const;

/** Environment schema for connector-runner. */
export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    GRPC_PORT: z.coerce.number().int().min(0).default(DEFAULT_GRPC_PORT),
    EGRESS_PROXY_URL: z
      .string()
      .url()
      .refine((u) => new URL(u).protocol === 'http:', {
        message: 'EGRESS_PROXY_URL must use http: (https proxies are unsupported)',
      })
      .default(DEFAULT_EGRESS_PROXY_URL),
    HTTP_TOOL_IDS: z
      .string()
      .default(DEFAULT_HTTP_TOOL_IDS)
      .transform((v) =>
        v
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
      ),
    WEB_SEARCH_PROVIDER: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.enum(SEARCH_PROVIDERS).optional(),
    ),
    /** Must equal the egress-proxy EGRESS_UPSTREAM_TIMEOUT_MS; web_fetch's deadline is this + 2 s. */
    EGRESS_UPSTREAM_TIMEOUT_MS: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.coerce.number().int().positive().optional(),
    ),
    GRPC_TLS_CERT: z.string().min(1).optional(),
    GRPC_TLS_KEY: z.string().min(1).optional(),
    GRPC_TLS_CA: z.string().min(1).optional(),
    LOG_LEVEL: z.string().default('info'),
  })
  .refine(
    (c) => {
      const set = TLS_KEYS.filter((k) => c[k] !== undefined).length;
      return set === 0 || set === TLS_KEYS.length;
    },
    { message: 'GRPC_TLS_CERT, GRPC_TLS_KEY and GRPC_TLS_CA must be set together' },
  );

/** Parsed connector-runner configuration. */
export type Config = z.output<typeof configSchema>;
