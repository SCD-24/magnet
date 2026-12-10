import { createHash } from 'node:crypto';
import { CatalogFetchError, fetchModels, isFirstPartyOpenai, secretOf } from './catalog-fetch.js';
import type { Provider } from './config.js';
import {
  anthropicEffortMode,
  geminiSupportsEffort,
  geminiSupportsThinkingLevel,
  openaiSupportsEffort,
  staticContextLength,
} from './model-capabilities.js';
import { staticPricing } from './static-pricing.js';
import type { StaticCacheTtl } from './static-pricing.js';
import type { Credential } from './vault.js';

/** Default catalogue cache lifetime (1 hour). */
export const DEFAULT_CATALOG_TTL_MS = 3_600_000;
export { CATALOG_FETCH_TIMEOUT_MS } from './catalog-fetch.js';

const HTTP_UNAUTHORIZED = 401;

/** USD per one million tokens. */
export interface CatalogPricing {
  inputPerMillion: number;
  outputPerMillion: number;
  /** USD per million cached-read input tokens, when the catalogue lists one. */
  cacheReadPerMillion?: number;
  /** USD per million cache-write input tokens, when known. */
  cacheWritePerMillion?: number;
  /** USD per million cache-write input tokens with a 1h TTL, when known. */
  cacheWrite1hPerMillion?: number;
}

/** One model offered by a provider to the user. */
export interface CatalogModel {
  provider: Provider;
  model: string;
  displayName: string;
  contextLength?: number;
  pricing?: CatalogPricing;
  /** Max output tokens per response, when the catalogue lists one. */
  maxOutputTokens?: number;
  /** Whether the model honours GenerateRequest.effort. */
  supportsEffort?: boolean;
}

/** Result of a catalogue lookup; `degraded` means the fetch failed with nothing to fall back on. */
export interface CatalogResult {
  models: CatalogModel[];
  degraded: boolean;
  /** Set on a degraded result whose fetch the provider rejected with 401. */
  unauthorized?: true;
}

/** Options for {@link createProviderCatalog}. */
export interface ProviderCatalogOptions {
  fetch: typeof fetch;
  now: () => number;
  ttlMs?: number;
  openrouterBaseUrl: string;
  /** Gemini OpenAI-compatible base URL; defaults to Google's. */
  geminiBaseUrl?: string;
  /**
   * Google API origin of the Interactions API. When set, Gemini models come from Google's native
   * list (`/v1beta/models`, key in `x-goog-api-key`) and effort follows `thinking_level`; unset
   * keeps the OpenAI-compatible list.
   */
  geminiInteractionsBaseUrl?: string;
  anthropicBaseUrl?: string;
  openaiBaseUrl?: string;
  /** Anthropic cache-write TTL that selects the static cache-write price. */
  anthropicCacheTtl?: StaticCacheTtl;
  logger: { warn(obj: object, msg: string): void };
}

/** Per-provider model catalogue fetched with the user's own credential. */
export interface ProviderCatalog {
  list(provider: Provider, credential: Credential): Promise<CatalogResult>;
  /**
   * Whether the user's catalogue lists the model: 'yes', 'no' (a healthy catalogue without it),
   * 'unauthorized' (the lookup was degraded by a 401) or 'unknown' (the lookup was otherwise
   * degraded and nothing could vouch for the model).
   */
  has(provider: Provider, credential: Credential, model: string): Promise<ModelPresence>;
  /**
   * Pricing of a model: the already-cached live catalogue price (stale entries included), else
   * the static first-party price for an Anthropic/OpenAI credential (api key or subscription,
   * priced at the API price). Never calls the
   * provider; undefined when neither knows the model.
   */
  priceOf(provider: Provider, credential: Credential, model: string): CatalogPricing | undefined;
  /**
   * Max output tokens of a model from the already-cached catalogue (stale entries included).
   * Never calls the provider; undefined on a cache miss or when no limit is known.
   */
  maxOutputOf(provider: Provider, credential: Credential, model: string): number | undefined;
  /**
   * Whether the model honours an effort setting: the cached catalogue entry, else the model-id
   * map for Anthropic and first-party OpenAI. Never calls the provider; false when unknown
   * (an OpenRouter cache miss, or any model on a non-OpenAI OpenAI-compatible base URL).
   */
  supportsEffortOf(provider: Provider, credential: Credential, model: string): boolean;
  /**
   * Context window: the cached catalogue entry, else the model-id map. Never calls the
   * provider; undefined when unknown.
   */
  contextLengthOf(provider: Provider, credential: Credential, model: string): number | undefined;
}

/**
 * Whether a model is in the user's catalogue; 'unauthorized' when the read was rejected with a
 * 401, 'unknown' when the catalogue could not be read otherwise.
 */
export type ModelPresence = 'yes' | 'no' | 'unknown' | 'unauthorized';

/** SHA-256 fingerprint of the credential secret; the secret itself is never used as a key. */
function fingerprint(cred: Credential): string {
  return createHash('sha256')
    .update(`${cred.kind}:${secretOf(cred)}`)
    .digest('hex');
}

interface Entry {
  models: CatalogModel[];
  expires: number;
}

async function hasModel(
  list: ProviderCatalog['list'],
  provider: Provider,
  cred: Credential,
  model: string,
): Promise<ModelPresence> {
  const { models, degraded, unauthorized } = await list(provider, cred);
  if (models.some((m) => m.model === model)) return 'yes';
  if (!degraded) return 'no';
  return unauthorized === true ? 'unauthorized' : 'unknown';
}

/** Price from the cache only (stale entries included); the subscription path is never cached. */
function cachedPrice(
  cache: Map<string, Entry>,
  provider: Provider,
  cred: Credential,
  model: string,
): CatalogPricing | undefined {
  const hit = cache.get(`${provider}:${fingerprint(cred)}`);
  return hit?.models.find((m) => m.model === model)?.pricing;
}

/**
 * Live cached price, else the static table, for api_key and subscription credentials alike
 * (subscription turns are priced at the API price). No fetch, so it works on a cold cache.
 */
function priceFor(
  cache: Map<string, Entry>,
  ttl: StaticCacheTtl | undefined,
  provider: Provider,
  cred: Credential,
  model: string,
): CatalogPricing | undefined {
  const live = cachedPrice(cache, provider, cred, model);
  if (live !== undefined) return live;
  return staticPricing(provider, model, ttl);
}

/** The cached catalogue entry of a model (stale entries included). */
function cachedModel(
  cache: Map<string, Entry>,
  provider: Provider,
  cred: Credential,
  model: string,
): CatalogModel | undefined {
  return cache.get(`${provider}:${fingerprint(cred)}`)?.models.find((m) => m.model === model);
}

/** Effort support from the model-id map; OpenRouter has no map (its catalogue says). */
function staticEffort(
  o: ProviderCatalogOptions,
  provider: Provider,
  cred: Credential,
  model: string,
) {
  if (provider === 'anthropic') return anthropicEffortMode(model) !== undefined;
  if (provider === 'openai')
    return isFirstPartyOpenai(o.openaiBaseUrl, cred) && openaiSupportsEffort(model);
  if (provider === 'gemini') {
    return o.geminiInteractionsBaseUrl === undefined
      ? geminiSupportsEffort(model)
      : geminiSupportsThinkingLevel(model);
  }
  return false;
}

/** Context window from the model-id map; only first-party OpenAI ids are mapped. */
function staticContext(
  o: ProviderCatalogOptions,
  provider: Provider,
  cred: Credential,
  model: string,
) {
  if (provider === 'openai' && !isFirstPartyOpenai(o.openaiBaseUrl, cred)) return undefined;
  return staticContextLength(provider, model);
}

function capabilityLookups(o: ProviderCatalogOptions, cache: Map<string, Entry>) {
  return {
    maxOutputOf: (provider: Provider, cred: Credential, model: string) =>
      cachedModel(cache, provider, cred, model)?.maxOutputTokens,
    supportsEffortOf: (provider: Provider, cred: Credential, model: string) =>
      cachedModel(cache, provider, cred, model)?.supportsEffort ??
      staticEffort(o, provider, cred, model),
    contextLengthOf: (provider: Provider, cred: Credential, model: string) =>
      cachedModel(cache, provider, cred, model)?.contextLength ??
      staticContext(o, provider, cred, model),
  };
}

/** A non-degraded empty catalogue result. */
function noModels(): CatalogResult {
  return { models: [], degraded: false };
}

function makeLoader(o: ProviderCatalogOptions, cache: Map<string, Entry>) {
  const ttl = o.ttlMs ?? DEFAULT_CATALOG_TTL_MS;
  return async (key: string, provider: Provider, cred: Credential): Promise<CatalogResult> => {
    try {
      const models = await fetchModels(o, provider, cred);
      cache.set(key, { models, expires: o.now() + ttl });
      return { models, degraded: false };
    } catch (err) {
      const status = err instanceof CatalogFetchError ? err.status : undefined;
      o.logger.warn({ provider, status }, 'model catalogue fetch failed');
      const stale = cache.get(key);
      if (stale !== undefined) return { models: stale.models, degraded: false };
      if (status === HTTP_UNAUTHORIZED) return { models: [], degraded: true, unauthorized: true };
      return { models: [], degraded: true };
    }
  };
}

/**
 * Create the provider catalogue: lists models via each provider's API with the user's own
 * credential, cached per provider + credential fingerprint, with single-flight fetches and
 * stale-on-error fallback.
 * @param opts - fetch, clock, ttl, base urls and logger.
 * @returns the catalogue.
 */
export function createProviderCatalog(opts: ProviderCatalogOptions): ProviderCatalog {
  const cache = new Map<string, Entry>();
  const inflight = new Map<string, Promise<CatalogResult>>();
  const load = makeLoader(opts, cache);
  async function list(provider: Provider, cred: Credential): Promise<CatalogResult> {
    // ChatGPT subscription credentials have no model-list endpoint: defaults only.
    if (provider === 'openai' && cred.kind === 'subscription') return noModels();
    const key = `${provider}:${fingerprint(cred)}`;
    const hit = cache.get(key);
    if (hit !== undefined && hit.expires > opts.now()) {
      return { models: hit.models, degraded: false };
    }
    const pending = inflight.get(key);
    if (pending !== undefined) return pending;
    const p = load(key, provider, cred).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  return {
    list,
    priceOf: (provider, cred, model) =>
      priceFor(cache, opts.anthropicCacheTtl, provider, cred, model),
    ...capabilityLookups(opts, cache),
    has: (provider, cred, model) => hasModel(list, provider, cred, model),
  };
}
