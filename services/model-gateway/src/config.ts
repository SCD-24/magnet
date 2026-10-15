import { z } from 'zod';

/** Default HTTP port for model-gateway. */
export const DEFAULT_PORT = 4090;

/** Default gRPC port for model-gateway. */
export const DEFAULT_GRPC_PORT = 4102;

/** Default Vault KV v2 path of the Anthropic credential. */
export const DEFAULT_ANTHROPIC_SECRET_PATH = 'secret/llm/anthropic';

/** Default Vault KV v2 path of the OpenAI credential. */
export const DEFAULT_OPENAI_SECRET_PATH = 'secret/llm/openai';

/** Default Vault KV v2 path of the OpenRouter credential. */
export const DEFAULT_OPENROUTER_SECRET_PATH = 'secret/llm/openrouter';

/** Default OpenRouter API base URL. */
export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

/** Default model (provider:model) for COORDINATOR (frontier) tasks. */
export const DEFAULT_MODEL_FRONTIER = 'anthropic:claude-sonnet-4-5';

/** Default model (provider:model) for TRIAGE (cheap) tasks. */
export const DEFAULT_MODEL_CHEAP = 'anthropic:claude-haiku-4-5';

/** Supported model providers. */
export const PROVIDERS = ['anthropic', 'openai', 'openrouter'] as const;

/** A supported provider name. */
export type Provider = (typeof PROVIDERS)[number];

/** A parsed `provider:model` reference. */
export interface ModelRef {
  provider: Provider;
  model: string;
}

/**
 * Parse `provider:model`, splitting on the first ':' (model ids may contain ':' and '/').
 * @param raw - the reference string.
 * @returns the parsed reference.
 * @throws Error when the provider is unknown or the model is empty.
 */
export function parseModelRef(raw: string): ModelRef {
  const idx = raw.indexOf(':');
  const provider = idx < 0 ? raw : raw.slice(0, idx);
  const model = idx < 0 ? '' : raw.slice(idx + 1);
  if (!(PROVIDERS as readonly string[]).includes(provider)) {
    throw new Error(`unknown provider in model ref: ${provider}`);
  }
  if (model === '') throw new Error('model ref must be provider:model with a non-empty model');
  return { provider: provider as Provider, model };
}

/** Canonical `provider:model` key for allowlist lookups. */
export const modelKey = (ref: ModelRef): string => `${ref.provider}:${ref.model}`;

const TLS_KEYS = ['GRPC_TLS_CERT', 'GRPC_TLS_KEY', 'GRPC_TLS_CA'] as const;

/** Treat empty env strings (as in .env.example) as unset. */
const emptyAsUnset = (v: unknown): unknown => (v === '' ? undefined : v);

const optional = z.preprocess(emptyAsUnset, z.string().min(1).optional());
const withDefault = (d: string): z.ZodEffects<z.ZodDefault<z.ZodString>> =>
  z.preprocess(emptyAsUnset, z.string().min(1).default(d)) as never;

const modelRef = (d: string): z.ZodType<ModelRef, z.ZodTypeDef, unknown> =>
  z.preprocess(emptyAsUnset, z.string().default(d)).transform((s, ctx) => {
    try {
      return parseModelRef(s);
    } catch (e) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
      return z.NEVER;
    }
  }) as never;

const allowlist = z.preprocess(emptyAsUnset, z.string().default('')).transform((s, ctx) => {
  const refs: ModelRef[] = [];
  for (const part of s
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '')) {
    try {
      refs.push(parseModelRef(part));
    } catch (e) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
    }
  }
  return refs;
});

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
    OPENAI_SECRET_PATH: withDefault(DEFAULT_OPENAI_SECRET_PATH),
    OPENROUTER_SECRET_PATH: withDefault(DEFAULT_OPENROUTER_SECRET_PATH),
    OPENROUTER_BASE_URL: withDefault(DEFAULT_OPENROUTER_BASE_URL),
    MODEL_FRONTIER: modelRef(DEFAULT_MODEL_FRONTIER),
    MODEL_CHEAP: modelRef(DEFAULT_MODEL_CHEAP),
    MODEL_ALLOWLIST: allowlist,
    ANTHROPIC_CACHE_TTL: z.preprocess(emptyAsUnset, z.enum(['5m', '1h']).default('5m')),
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
