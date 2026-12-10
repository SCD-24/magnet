import { SHARED_BUCKET } from '@magnet/db';
import { z } from 'zod';

/** Default HTTP port for memory-engine. */
export const DEFAULT_PORT = 4080;

/** Default gRPC port for memory-engine. */
export const DEFAULT_GRPC_PORT = 4103;

/** Default pause between brain job runs: one hour; `0` switches the loop off. */
export const DEFAULT_BRAIN_JOB_INTERVAL_MS = 3_600_000;

/** Default pause between retrieval indexer runs in ms; `0` switches the loop off. */
export const DEFAULT_RETRIEVAL_INDEX_INTERVAL_MS = 5000;

/** Providers the model gateway knows: the only prefixes `RETRIEVAL_EMBEDDING_MODEL` may carry. */
export const EMBEDDING_PROVIDERS = ['anthropic', 'openai', 'openrouter', 'gemini'] as const;

const TLS_KEYS = ['GRPC_TLS_CERT', 'GRPC_TLS_KEY', 'GRPC_TLS_CA'] as const;

/** Environment keys of the shared-files object store credentials (all or none). */
const S3_KEYS = [
  'SHARED_FILES_S3_ENDPOINT',
  'SHARED_FILES_S3_ACCESS_KEY',
  'SHARED_FILES_S3_SECRET_KEY',
] as const;

/** Optional string where an empty value counts as unset. */
const optionalString = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().min(1).optional(),
);

const EMBEDDING_PROVIDER_SET: ReadonlySet<string> = new Set(EMBEDDING_PROVIDERS);

/**
 * Split `<provider>:<model>` at the first colon.
 * @param value - raw RETRIEVAL_EMBEDDING_MODEL.
 * @returns the parts, or undefined when the provider is unknown or the model is empty.
 */
function splitEmbeddingModel(value: string): { provider: string; model: string } | undefined {
  const at = value.indexOf(':');
  if (at < 0) return undefined;
  const provider = value.slice(0, at);
  const model = value.slice(at + 1);
  return EMBEDDING_PROVIDER_SET.has(provider) && model.trim() !== ''
    ? { provider, model }
    : undefined;
}

/** Environment schema for memory-engine. */
export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    GRPC_PORT: z.coerce.number().int().min(0).default(DEFAULT_GRPC_PORT),
    DATABASE_URL: z.string().optional(),
    GRPC_TLS_CERT: z.string().min(1).optional(),
    GRPC_TLS_KEY: z.string().min(1).optional(),
    GRPC_TLS_CA: z.string().min(1).optional(),
    LOG_LEVEL: z.string().default('info'),
    // An empty or whitespace-only value counts as unset (zod would coerce it to 0, switching the job off).
    BRAIN_JOB_INTERVAL_MS: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.coerce.number().int().min(0).default(DEFAULT_BRAIN_JOB_INTERVAL_MS),
    ),
    // NATIVE_DEVELOPMENT: 'true' or '1' turns the retrieval index on (the same parsing as
    // platform-api); off by default (unset, empty or anything else is off).
    NATIVE_DEVELOPMENT: z.preprocess(
      (v) => (typeof v === 'string' ? ['true', '1'].includes(v.trim().toLowerCase()) : v),
      z.boolean().default(false),
    ),
    // Pause between retrieval indexer runs in ms; 0 switches the loop off.
    RETRIEVAL_INDEX_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(0)
      .default(DEFAULT_RETRIEVAL_INDEX_INTERVAL_MS),
    // Empty means no deployment embedding model; else `<provider>:<model>`, provider known to the
    // model gateway.
    RETRIEVAL_EMBEDDING_MODEL: z
      .string()
      .default('')
      .refine((v) => v === '' || splitEmbeddingModel(v) !== undefined, {
        error:
          'RETRIEVAL_EMBEDDING_MODEL must be empty or <provider>:<model> with a known provider',
      }),
    // Without it no embedding is ever requested.
    MODEL_GATEWAY_URL: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(1).optional(),
    ),
    // Read-only object-store user for the shared-file bytes: endpoint and both keys set together
    // or none; an empty or unset bucket means SHARED_BUCKET.
    SHARED_FILES_S3_ENDPOINT: optionalString,
    SHARED_FILES_S3_ACCESS_KEY: optionalString,
    SHARED_FILES_S3_SECRET_KEY: optionalString,
    SHARED_FILES_S3_BUCKET: optionalString,
  })
  .refine(
    (c) => {
      const set = TLS_KEYS.filter((k) => c[k] !== undefined).length;
      return set === 0 || set === TLS_KEYS.length;
    },
    { error: 'GRPC_TLS_CERT, GRPC_TLS_KEY and GRPC_TLS_CA must be set together' },
  )
  .refine(
    (c) => {
      const set = S3_KEYS.filter((k) => c[k] !== undefined).length;
      return set === 0 || set === S3_KEYS.length;
    },
    {
      error:
        'SHARED_FILES_S3_ENDPOINT, SHARED_FILES_S3_ACCESS_KEY and SHARED_FILES_S3_SECRET_KEY must be set together',
    },
  );

/** Parsed memory-engine configuration. */
export type Config = z.output<typeof configSchema>;

/** The retrieval settings of a parsed {@link Config}. */
export interface RetrievalSettings {
  readonly enabled: boolean;
  readonly intervalMs: number;
  readonly embeddingModel: { provider: string; model: string } | undefined;
  readonly gatewayUrl: string | undefined;
}

/**
 * The retrieval view of a parsed configuration.
 * @param config - parsed memory-engine configuration.
 * @returns the flag, the indexer pause, the deployment embedding model and the gateway URL.
 */
export function retrievalSettings(config: Config): RetrievalSettings {
  return {
    enabled: config.NATIVE_DEVELOPMENT,
    intervalMs: config.RETRIEVAL_INDEX_INTERVAL_MS,
    embeddingModel: splitEmbeddingModel(config.RETRIEVAL_EMBEDDING_MODEL),
    gatewayUrl: config.MODEL_GATEWAY_URL,
  };
}

/** The shared-files object store settings of a parsed {@link Config}. */
export interface FilesSettings {
  readonly endpoint: string;
  readonly accessKey: string;
  readonly secretKey: string;
  readonly bucket: string;
}

/**
 * The shared-files object store view of a parsed configuration.
 * @param config - parsed memory-engine configuration.
 * @returns endpoint, keys and bucket (SHARED_BUCKET when unset), or undefined when the store is unset.
 */
export function filesSettings(config: Config): FilesSettings | undefined {
  const {
    SHARED_FILES_S3_ENDPOINT: endpoint,
    SHARED_FILES_S3_ACCESS_KEY: accessKey,
    SHARED_FILES_S3_SECRET_KEY: secretKey,
  } = config;
  if (endpoint === undefined || accessKey === undefined || secretKey === undefined) {
    return undefined;
  }
  return { endpoint, accessKey, secretKey, bucket: config.SHARED_FILES_S3_BUCKET ?? SHARED_BUCKET };
}
