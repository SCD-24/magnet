import { z } from 'zod';

export const DEFAULT_PORT = 4100;
export const DEFAULT_GRPC_PORT = 4121;
export const DEFAULT_EGRESS_PROXY_URL = 'http://127.0.0.1:4212';

export const DEFAULT_HTTP_TOOL_IDS = 'http';

export const SEARCH_PROVIDERS = ['brave'] as const;

const TLS_KEYS = ['GRPC_TLS_CERT', 'GRPC_TLS_KEY', 'GRPC_TLS_CA'] as const;

export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    GRPC_PORT: z.coerce.number().int().min(0).default(DEFAULT_GRPC_PORT),
    EGRESS_PROXY_URL: z
      .string()
      .url()
      .refine((u) => new URL(u).protocol === 'http:', {
        error: 'EGRESS_PROXY_URL must use http: (https proxies are unsupported)',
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
    { error: 'GRPC_TLS_CERT, GRPC_TLS_KEY and GRPC_TLS_CA must be set together' },
  );

export type Config = z.output<typeof configSchema>;
