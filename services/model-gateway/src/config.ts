import { z } from 'zod';
import {
  DEFAULT_GEMINI_ORIGIN,
  GEMINI_API_HOST,
  isValidGeminiOrigin,
} from './providers/gemini-interactions-url.js';
import { isAcceptableBaseUrl } from './provider-base-url.js';
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS } from './providers/stream-idle.js';

/** Default HTTP port for model-gateway. */
export const DEFAULT_PORT = 4090;

/** Default gRPC port for model-gateway. */
export const DEFAULT_GRPC_PORT = 4102;

/** Default OpenRouter API base URL. */
export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

/**
 * Default Google Gemini API base URL: the OpenAI-compatible endpoint (the SDK appends
 * `/chat/completions`, `/models` and `/embeddings`). The key is sent as a bearer header.
 */
export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';

/** Default Google API origin for the Gemini Interactions API (`/v1beta/interactions`). */
export const DEFAULT_GEMINI_INTERACTIONS_BASE_URL = DEFAULT_GEMINI_ORIGIN;

/** The API the `gemini` provider calls for chat: the Interactions API or the OpenAI-compatible one. */
export const GEMINI_APIS = ['interactions', 'openai_compat'] as const;

/** Default Gemini chat API: Google's recommended Interactions API. */
export const DEFAULT_GEMINI_API = 'interactions';

/** Default ordered model list (provider:model, comma separated) for COORDINATOR tasks. */
export const DEFAULT_MODEL_FRONTIER =
  'anthropic:claude-sonnet-4-5,openai:gpt-5,openrouter:anthropic/claude-sonnet-4.5,gemini:gemini-4-carbon';

/** Default ordered model list (provider:model, comma separated) for TRIAGE tasks. */
export const DEFAULT_MODEL_CHEAP =
  'anthropic:claude-haiku-4-5,openai:gpt-5-mini,openrouter:anthropic/claude-haiku-4.5,gemini:gemini-3.5-flash-lite';

/** Default Anthropic OAuth authorize URL. */
export const DEFAULT_ANTHROPIC_OAUTH_AUTHORIZE_URL = 'https://claude.ai/oauth/authorize';

/** Default Anthropic OAuth token URL. */
export const DEFAULT_ANTHROPIC_OAUTH_TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token';

/** Default Anthropic OAuth redirect URI. */
export const DEFAULT_ANTHROPIC_OAUTH_REDIRECT_URI =
  'https://console.anthropic.com/oauth/code/callback';

/** Default OpenAI OAuth authorize URL. */
export const DEFAULT_OPENAI_OAUTH_AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize';

/** Default OpenAI OAuth token URL. */
export const DEFAULT_OPENAI_OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token';

/** Default OpenAI OAuth redirect URI. */
export const DEFAULT_OPENAI_OAUTH_REDIRECT_URI = 'http://localhost:1455/auth/callback';

/** Default Anthropic API base URL (model catalogue). */
export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

/** Default OpenAI API base URL (model catalogue). */
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com';

/** Default model catalogue cache lifetime in ms (1 hour). */
export const DEFAULT_MODEL_CATALOG_TTL_MS = 3_600_000;

/** Default ChatGPT backend base URL. */
export const DEFAULT_CHATGPT_BASE_URL = 'https://chatgpt.com/backend-api';

/** Default concurrent IntentJudge calls (a pool separate from Generate). */
export const DEFAULT_INTENT_JUDGE_MAX_CONCURRENCY = 8;

/** Default TypeSafe API base URL (decision provider). */
export const DEFAULT_TYPESAFE_BASE_URL = 'https://api.typesafe.ai';

/** Default per-decision timeout in ms for a routing decision call. */
export const DEFAULT_ROUTE_DECISION_TIMEOUT_MS = 3000;

/** Default concurrent routing decisions. */
export const DEFAULT_ROUTE_MAX_CONCURRENCY = 8;

/** Supported model providers. */
export const PROVIDERS = ['anthropic', 'openai', 'openrouter', 'gemini'] as const;

/**
 * Decision providers: connections stored like a provider key (`users/<uid>/llm/<name>`) that
 * decide routing. They are not chat providers and are deliberately absent from PROVIDERS.
 */
export const DECISION_PROVIDERS = ['typesafe'] as const;

/** A supported decision provider. */
export type DecisionProvider = (typeof DECISION_PROVIDERS)[number];

/** True when the name is a decision provider. */
export const isDecisionProvider = (name: string): name is DecisionProvider =>
  (DECISION_PROVIDERS as readonly string[]).includes(name);

/** True when the name has a document under `users/<uid>/llm/`: a model or decision provider. */
export const isStoredProvider = (name: string): boolean =>
  (PROVIDERS as readonly string[]).includes(name) || isDecisionProvider(name);

/**
 * Credential handles: API-key-only connections that are never model providers. Each is stored
 * for the egress proxy at `users/<uid>/creds/<handle>` and is deliberately absent from PROVIDERS.
 */
export const CREDENTIAL_HANDLES = ['web-search'] as const;

/** A supported credential handle. */
export type CredentialHandle = (typeof CREDENTIAL_HANDLES)[number];

/** True when the name is a credential handle (not a model provider). */
export const isCredentialHandle = (name: string): name is CredentialHandle =>
  (CREDENTIAL_HANDLES as readonly string[]).includes(name);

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

/**
 * The class default list with a built-in default appended for every provider the list does not
 * mention. A user with one connected provider then always resolves a class default, even when an
 * operator's MODEL_FRONTIER / MODEL_CHEAP names other providers only. Listed entries keep their
 * order and come first, so an operator's preference still wins when its provider is connected.
 * @param list - the configured list.
 * @param builtIn - the shipped list (one or more entries per provider).
 * @returns the list followed by the built-in entry of each provider it lacks.
 */
export function withProviderDefaults(list: ModelRef[], builtIn: ModelRef[]): ModelRef[] {
  const covered = new Set<string>(list.map((r) => r.provider));
  const extra: ModelRef[] = [];
  for (const ref of builtIn) {
    if (covered.has(ref.provider)) continue;
    covered.add(ref.provider);
    extra.push(ref);
  }
  return [...list, ...extra];
}

const builtIn = (list: string): ModelRef[] => list.split(',').map((part) => parseModelRef(part));

/**
 * The COORDINATOR and TRIAGE class defaults the gateway runs with: the configured lists, each
 * completed with the shipped default of every provider it omits ({@link withProviderDefaults}).
 * @param config - the configured MODEL_FRONTIER and MODEL_CHEAP lists.
 * @returns the frontier and cheap lists.
 */
export function classDefaultLists(config: {
  MODEL_FRONTIER: ModelRef[];
  MODEL_CHEAP: ModelRef[];
}): { frontier: ModelRef[]; cheap: ModelRef[] } {
  return {
    frontier: withProviderDefaults(config.MODEL_FRONTIER, builtIn(DEFAULT_MODEL_FRONTIER)),
    cheap: withProviderDefaults(config.MODEL_CHEAP, builtIn(DEFAULT_MODEL_CHEAP)),
  };
}

/** Canonical `provider:model` key for allowlist lookups. */
export const modelKey = (ref: ModelRef): string => `${ref.provider}:${ref.model}`;

const TLS_KEYS = ['GRPC_TLS_CERT', 'GRPC_TLS_KEY', 'GRPC_TLS_CA'] as const;

/** Treat empty env strings (as in .env.example) as unset. */
const emptyAsUnset = (v: unknown): unknown => (v === '' ? undefined : v);

const optional = z.preprocess(emptyAsUnset, z.string().min(1).optional());
const withDefault = (d: string): z.ZodType<string, unknown> =>
  z.preprocess(emptyAsUnset, z.string().min(1).default(d));

const refList = (s: string, ctx: z.RefinementCtx): ModelRef[] => {
  const refs: ModelRef[] = [];
  for (const part of s
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '')) {
    try {
      refs.push(parseModelRef(part));
    } catch (e) {
      ctx.addIssue({ code: 'custom', message: (e as Error).message });
    }
  }
  return refs;
};

const modelList = (d: string): z.ZodType<ModelRef[], unknown> =>
  z.preprocess(emptyAsUnset, z.string().default(d)).transform(refList);

const allowlist = z.preprocess(emptyAsUnset, z.string().default('')).transform(refList);

const emptyDefault = z.preprocess(emptyAsUnset, z.string().default(''));

/** Boolean env flag: `true`/`1` turn it on; unset, empty or anything else is off. */
const boolFlag = z.preprocess(
  emptyAsUnset,
  z
    .string()
    .default('false')
    .transform((v) => v === 'true' || v === '1'),
);

/** Provider base URLs checked by {@link isAcceptableBaseUrl} (the key of each goes to that URL). */
const PROVIDER_BASE_URL_KEYS = [
  'ANTHROPIC_BASE_URL',
  'OPENAI_BASE_URL',
  'OPENROUTER_BASE_URL',
  'CHATGPT_BASE_URL',
  'GEMINI_BASE_URL',
  'TYPESAFE_BASE_URL',
] as const;

/** Fixed start-up error for a refused base URL: names the variable and the rule, never the value. */
function baseUrlMessage(
  key: (typeof PROVIDER_BASE_URL_KEYS)[number],
  allowCustom: boolean,
): string {
  if (key === 'GEMINI_BASE_URL' && allowCustom) {
    // The override does not lift the Google pin: only a loopback stub may differ.
    return `${key} must be an https URL on ${GEMINI_API_HOST} (or a loopback address) with no credentials, query or fragment`;
  }
  const pin = key === 'GEMINI_BASE_URL' ? ' on ' + GEMINI_API_HOST : '';
  return (
    key +
    ' must be an https URL' +
    pin +
    ' with no credentials, query or fragment and a public host;' +
    ' set ALLOW_CUSTOM_PROVIDER_BASE_URLS=true to use another or a private host'
  );
}

/** The Interactions origin: Google, or a loopback stub with the override. */
function checkInteractionsBaseUrl(raw: string, allowCustom: boolean, ctx: z.RefinementCtx): void {
  if (isAcceptableBaseUrl(raw, { pinnedHost: GEMINI_API_HOST, allowCustom })) return;
  ctx.addIssue({
    code: 'custom',
    path: ['GEMINI_INTERACTIONS_BASE_URL'],
    message:
      'GEMINI_INTERACTIONS_BASE_URL must be https://' +
      GEMINI_API_HOST +
      '; set ALLOW_CUSTOM_PROVIDER_BASE_URLS=true to use a loopback stub',
  });
}

/** Refuse provider base URLs that break the rules above, with fixed messages that never echo them. */
function checkProviderBaseUrls(
  c: { ALLOW_CUSTOM_PROVIDER_BASE_URLS: boolean; GEMINI_INTERACTIONS_BASE_URL: string } & Record<
    (typeof PROVIDER_BASE_URL_KEYS)[number],
    string
  >,
  ctx: z.RefinementCtx,
): void {
  const allowCustom = c.ALLOW_CUSTOM_PROVIDER_BASE_URLS;
  for (const key of PROVIDER_BASE_URL_KEYS) {
    const rule = {
      allowCustom,
      ...(key === 'GEMINI_BASE_URL' ? { pinnedHost: GEMINI_API_HOST } : {}),
    };
    if (!isAcceptableBaseUrl(c[key], rule)) {
      ctx.addIssue({ code: 'custom', path: [key], message: baseUrlMessage(key, allowCustom) });
    }
  }
  checkInteractionsBaseUrl(c.GEMINI_INTERACTIONS_BASE_URL, allowCustom, ctx);
}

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
    ALLOW_CUSTOM_PROVIDER_BASE_URLS: boolFlag,
    CLAUDE_SUBSCRIPTION_AVAILABLE: boolFlag,
    ANTHROPIC_OAUTH_CLIENT_ID: emptyDefault,
    ANTHROPIC_OAUTH_AUTHORIZE_URL: withDefault(DEFAULT_ANTHROPIC_OAUTH_AUTHORIZE_URL),
    ANTHROPIC_OAUTH_TOKEN_URL: withDefault(DEFAULT_ANTHROPIC_OAUTH_TOKEN_URL),
    ANTHROPIC_OAUTH_REDIRECT_URI: withDefault(DEFAULT_ANTHROPIC_OAUTH_REDIRECT_URI),
    OPENAI_OAUTH_CLIENT_ID: emptyDefault,
    OPENAI_OAUTH_AUTHORIZE_URL: withDefault(DEFAULT_OPENAI_OAUTH_AUTHORIZE_URL),
    OPENAI_OAUTH_TOKEN_URL: withDefault(DEFAULT_OPENAI_OAUTH_TOKEN_URL),
    OPENAI_OAUTH_REDIRECT_URI: withDefault(DEFAULT_OPENAI_OAUTH_REDIRECT_URI),
    CHATGPT_BASE_URL: withDefault(DEFAULT_CHATGPT_BASE_URL),
    OPENROUTER_BASE_URL: withDefault(DEFAULT_OPENROUTER_BASE_URL),
    // Checked against ALLOW_CUSTOM_PROVIDER_BASE_URLS below (fixed messages, the value is never echoed).
    GEMINI_BASE_URL: withDefault(DEFAULT_GEMINI_BASE_URL),
    GEMINI_API: z.preprocess(emptyAsUnset, z.enum(GEMINI_APIS).default(DEFAULT_GEMINI_API)),
    // The Interactions API key goes only to Google's origin (or loopback for a stub); fixed message, no echo.
    GEMINI_INTERACTIONS_BASE_URL: withDefault(DEFAULT_GEMINI_ORIGIN).refine(isValidGeminiOrigin, {
      error:
        'GEMINI_INTERACTIONS_BASE_URL must be https://generativelanguage.googleapis.com or a loopback address',
    }),
    ANTHROPIC_BASE_URL: withDefault(DEFAULT_ANTHROPIC_BASE_URL),
    OPENAI_BASE_URL: withDefault(DEFAULT_OPENAI_BASE_URL),
    MODEL_CATALOG_TTL_MS: z.preprocess(
      emptyAsUnset,
      z.coerce.number().int().min(0).default(DEFAULT_MODEL_CATALOG_TTL_MS),
    ),
    MODEL_STREAM_IDLE_TIMEOUT_MS: z.preprocess(
      emptyAsUnset,
      z.coerce.number().int().min(1).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
    ),
    MODEL_FRONTIER: modelList(DEFAULT_MODEL_FRONTIER),
    MODEL_CHEAP: modelList(DEFAULT_MODEL_CHEAP),
    MODEL_ALLOWLIST: allowlist,
    ANTHROPIC_CACHE_TTL: z.preprocess(emptyAsUnset, z.enum(['5m', '1h']).default('5m')),
    ANTHROPIC_CACHE_TTL_STABLE: z.preprocess(emptyAsUnset, z.enum(['5m', '1h']).default('1h')),
    INTENT_JUDGE_MAX_CONCURRENCY: z.preprocess(
      emptyAsUnset,
      z.coerce.number().int().min(1).default(DEFAULT_INTENT_JUDGE_MAX_CONCURRENCY),
    ),
    TYPESAFE_BASE_URL: withDefault(DEFAULT_TYPESAFE_BASE_URL),
    ROUTE_DECISION_TIMEOUT_MS: z.preprocess(
      emptyAsUnset,
      z.coerce.number().int().min(1).default(DEFAULT_ROUTE_DECISION_TIMEOUT_MS),
    ),
    ROUTE_MAX_CONCURRENCY: z.preprocess(
      emptyAsUnset,
      z.coerce.number().int().min(1).default(DEFAULT_ROUTE_MAX_CONCURRENCY),
    ),
    LOG_LEVEL: z.string().default('info'),
  })
  .refine(
    (c) => {
      const set = TLS_KEYS.filter((k) => c[k] !== undefined).length;
      return set === 0 || set === TLS_KEYS.length;
    },
    { error: 'GRPC_TLS_CERT, GRPC_TLS_KEY and GRPC_TLS_CA must be set together' },
  )
  .superRefine(checkProviderBaseUrls);

/** Parsed model-gateway configuration. */
export type Config = z.output<typeof configSchema>;
