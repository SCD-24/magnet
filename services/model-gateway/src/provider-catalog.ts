import { createHash } from 'node:crypto';
import { CatalogFetchError, fetchModels, isFirstPartyOpenai, secretOf } from './catalog-fetch.js';
import type { Provider } from './config.js';
import { fetchEmbeddingModels } from './embedding-catalog-fetch.js';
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

export const DEFAULT_CATALOG_TTL_MS = 3_600_000;
export { CATALOG_FETCH_TIMEOUT_MS } from './catalog-fetch.js';

const HTTP_UNAUTHORIZED = 401;

export interface CatalogPricing {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion?: number;
  cacheWritePerMillion?: number;
  cacheWrite1hPerMillion?: number;
}

export interface CatalogModel {
  provider: Provider;
  model: string;
  displayName: string;
  contextLength?: number;
  pricing?: CatalogPricing;
  maxOutputTokens?: number;
  supportsEffort?: boolean;
}

export interface CatalogResult {
  models: CatalogModel[];
  degraded: boolean;
  unauthorized?: true;
}

export interface ProviderCatalogOptions {
  fetch: typeof fetch;
  now: () => number;
  ttlMs?: number;
  openrouterBaseUrl: string;
  geminiBaseUrl?: string;
  geminiInteractionsBaseUrl?: string;
  anthropicBaseUrl?: string;
  openaiBaseUrl?: string;
  anthropicCacheTtl?: StaticCacheTtl;
  logger: { warn(obj: object, msg: string): void };
}

export interface ProviderCatalog {
  list(provider: Provider, credential: Credential): Promise<CatalogResult>;
  listEmbeddings?(provider: Provider, credential: Credential): Promise<CatalogResult>;
  has(provider: Provider, credential: Credential, model: string): Promise<ModelPresence>;
  priceOf(provider: Provider, credential: Credential, model: string): CatalogPricing | undefined;
  maxOutputOf(provider: Provider, credential: Credential, model: string): number | undefined;
  supportsEffortOf(provider: Provider, credential: Credential, model: string): boolean;
  contextLengthOf(provider: Provider, credential: Credential, model: string): number | undefined;
}

export type ModelPresence = 'yes' | 'no' | 'unknown' | 'unauthorized';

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

function cachedPrice(
  cache: Map<string, Entry>,
  provider: Provider,
  cred: Credential,
  model: string,
): CatalogPricing | undefined {
  const hit = cache.get(`${provider}:${fingerprint(cred)}`);
  return hit?.models.find((m) => m.model === model)?.pricing;
}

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

function cachedModel(
  cache: Map<string, Entry>,
  provider: Provider,
  cred: Credential,
  model: string,
): CatalogModel | undefined {
  return cache.get(`${provider}:${fingerprint(cred)}`)?.models.find((m) => m.model === model);
}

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

function noModels(): CatalogResult {
  return { models: [], degraded: false };
}

function makeLoader(
  o: ProviderCatalogOptions,
  cache: Map<string, Entry>,
  fetcher: (
    o: ProviderCatalogOptions,
    provider: Provider,
    cred: Credential,
  ) => Promise<CatalogModel[]>,
  failureMsg: string,
) {
  const ttl = o.ttlMs ?? DEFAULT_CATALOG_TTL_MS;
  return async (key: string, provider: Provider, cred: Credential): Promise<CatalogResult> => {
    try {
      const models = await fetcher(o, provider, cred);
      cache.set(key, { models, expires: o.now() + ttl });
      return { models, degraded: false };
    } catch (err) {
      const status = err instanceof CatalogFetchError ? err.status : undefined;
      o.logger.warn({ provider, status }, failureMsg);
      const stale = cache.get(key);
      if (stale !== undefined) return { models: stale.models, degraded: false };
      if (status === HTTP_UNAUTHORIZED) return { models: [], degraded: true, unauthorized: true };
      return { models: [], degraded: true };
    }
  };
}

function cachedRead(
  opts: ProviderCatalogOptions,
  cache: Map<string, Entry>,
  inflight: Map<string, Promise<CatalogResult>>,
  load: (key: string, provider: Provider, cred: Credential) => Promise<CatalogResult>,
  key: string,
  provider: Provider,
  cred: Credential,
): Promise<CatalogResult> {
  const hit = cache.get(key);
  if (hit !== undefined && hit.expires > opts.now()) {
    return Promise.resolve({ models: hit.models, degraded: false });
  }
  const pending = inflight.get(key);
  if (pending !== undefined) return pending;
  const p = load(key, provider, cred).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

export function createProviderCatalog(opts: ProviderCatalogOptions): ProviderCatalog {
  const cache = new Map<string, Entry>();
  const inflight = new Map<string, Promise<CatalogResult>>();
  const load = makeLoader(opts, cache, fetchModels, 'model catalogue fetch failed');
  const loadEmbed = makeLoader(
    opts,
    cache,
    fetchEmbeddingModels,
    'embedding catalogue fetch failed',
  );
  function list(provider: Provider, cred: Credential): Promise<CatalogResult> {
    if (provider === 'openai' && cred.kind === 'subscription') return Promise.resolve(noModels());
    return cachedRead(
      opts,
      cache,
      inflight,
      load,
      `${provider}:${fingerprint(cred)}`,
      provider,
      cred,
    );
  }
  function listEmbeddings(provider: Provider, cred: Credential): Promise<CatalogResult> {
    if (cred.kind !== 'api_key' || provider === 'anthropic') return Promise.resolve(noModels());
    const key = `embed:${provider}:${fingerprint(cred)}`;
    return cachedRead(opts, cache, inflight, loadEmbed, key, provider, cred);
  }

  return {
    list,
    listEmbeddings,
    priceOf: (provider, cred, model) =>
      priceFor(cache, opts.anthropicCacheTtl, provider, cred, model),
    ...capabilityLookups(opts, cache),
    has: (provider, cred, model) => hasModel(list, provider, cred, model),
  };
}
