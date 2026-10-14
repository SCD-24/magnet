import { z } from 'zod';

/** Default HTTP port for model-gateway. */
export const DEFAULT_PORT = 4090;

/** Default gRPC port for model-gateway. */
export const DEFAULT_GRPC_PORT = 4102;

/** Default Vault KV v2 path of the Anthropic credential. */
export const DEFAULT_ANTHROPIC_SECRET_PATH = 'secret/llm/anthropic';

/** Default model for COORDINATOR (frontier) tasks. */
export const DEFAULT_MODEL_FRONTIER = 'claude-sonnet-4-5';

/** Default model for TRIAGE (cheap) tasks. */
export const DEFAULT_MODEL_CHEAP = 'claude-haiku-4-5';

const TLS_KEYS = ['GRPC_TLS_CERT', 'GRPC_TLS_KEY', 'GRPC_TLS_CA'] as const;

/** Treat empty env strings (as in .env.example) as unset. */
const emptyAsUnset = (v: unknown): unknown => (v === '' ? undefined : v);

const optional = z.preprocess(emptyAsUnset, z.string().min(1).optional());
const withDefault = (d: string): z.ZodEffects<z.ZodDefault<z.ZodString>> =>
  z.preprocess(emptyAsUnset, z.string().min(1).default(d)) as never;

/** Environment schema for model-gateway. */
export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    GRPC_PORT: z.coerce.number().int().min(0).default(DEFAULT_GRPC_PORT),
    GRPC_TLS_CERT: optional,
    GRPC_TLS_KEY: optional,
    GRPC_TLS_CA: optional,
    VAULT_ADDR: optional,
    VAULT_TOKEN: optional,
    ANTHROPIC_SECRET_PATH: withDefault(DEFAULT_ANTHROPIC_SECRET_PATH),
    ANTHROPIC_MODEL_FRONTIER: withDefault(DEFAULT_MODEL_FRONTIER),
    ANTHROPIC_MODEL_CHEAP: withDefault(DEFAULT_MODEL_CHEAP),
    LOG_LEVEL: z.string().default('info'),
  })
  .refine(
    (c) => {
      const set = TLS_KEYS.filter((k) => c[k] !== undefined).length;
      return set === 0 || set === TLS_KEYS.length;
    },
    { message: 'GRPC_TLS_CERT, GRPC_TLS_KEY and GRPC_TLS_CA must be set together' },
  );

/** Parsed model-gateway configuration. */
export type Config = z.output<typeof configSchema>;
