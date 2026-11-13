import { createHash } from 'node:crypto';
import type { Provider } from './config.js';
import { staticPricing } from './static-pricing.js';
import type { StaticCacheTtl } from './static-pricing.js';
import type { Credential } from './vault.js';

/** Default catalogue cache lifetime (1 hour). */
export const DEFAULT_CATALOG_TTL_MS = 3_600_000;
/** Per-request timeout for provider model-list calls. */
export const CATALOG_FETCH_TIMEOUT_MS = 10_000;

const ANTHROPIC_VERSION = '2023-06-01';
const ANTHROPIC_OAUTH_BETA = 'oauth-2025-04-20';
const ANTHROPIC_PAGE_LIMIT = 1000;
const ANTHROPIC_MAX_PAGES = 20;
const TOKENS_PER_MILLION = 1_000_000;
const PRECISION = 12;
const HTTP_UNAUTHORIZED = 401;
const NON_CHAT = /embedding|tts|whisper|dall-e|moderation|image|audio|realtime|transcribe/i;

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
}

/**
 * Whether a model is in the user's catalogue; 'unauthorized' when the read was rejected with a
 * 401, 'unknown' when the catalogue could not be read otherwise.
 */
export type ModelPresence = 'yes' | 'no' | 'unknown' | 'unauthorized';

/** A non-2xx or malformed provider reply; carries only the HTTP status. */
class CatalogFetchError extends Error {
  constructor(readonly status: number | undefined) {
    super('catalog fetch failed');
  }
}

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function secretOf(cred: Credential): string {
  return cred.kind === 'api_key' ? cred.apiKey : cred.accessToken;
}

/** SHA-256 fingerprint of the credential secret; the secret itself is never used as a key. */
function fingerprint(cred: Credential): string {
  return createHash('sha256')
    .update(`${cred.kind}:${secretOf(cred)}`)
    .digest('hex');
}

const trimSlash = (u: string): string => u.replace(/\/+$/, '');

async function getJson(
  doFetch: typeof fetch,
  url: string,
  headers: Record<string, string>,
): Promise<Json> {
  const res = await doFetch(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new CatalogFetchError(res.status);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new CatalogFetchError(res.status);
  }
  if (!isObj(body)) throw new CatalogFetchError(res.status);
  return body;
}

/** A positive integer token limit, else undefined. */
function tokenLimit(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined;
}

/** USD-per-token string to USD per million tokens; undefined when not a finite number >= 0. */
function perMillion(raw: unknown): number | undefined {
  const n = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Number((n * TOKENS_PER_MILLION).toPrecision(PRECISION));
}

/** OpenRouter per-token prices; cache prices are kept only when listed. */
function openrouterPricing(price: Json): CatalogPricing | undefined {
  const input = perMillion(price.prompt);
  const output = perMillion(price.completion);
  if (input === undefined || output === undefined) return undefined;
  const out: CatalogPricing = { inputPerMillion: input, outputPerMillion: output };
  const read = perMillion(price.input_cache_read);
  const write = perMillion(price.input_cache_write);
  const write1h = perMillion(price.input_cache_write_1h);
  if (read !== undefined) out.cacheReadPerMillion = read;
  if (write !== undefined) out.cacheWritePerMillion = write;
  if (write1h !== undefined) out.cacheWrite1hPerMillion = write1h;
  return out;
}

function openrouterModel(entry: unknown): CatalogModel | undefined {
  if (!isObj(entry)) return undefined;
  const id = str(entry.id);
  if (id === undefined) return undefined;
  const arch = isObj(entry.architecture) ? entry.architecture : {};
  if (!arr(arch.output_modalities).includes('text')) return undefined;
  if (!arr(entry.supported_parameters).includes('tools')) return undefined;
  const out: CatalogModel = {
    provider: 'openrouter',
    model: id,
    displayName: str(entry.name) ?? id,
  };
  const ctx = entry.context_length;
  if (typeof ctx === 'number' && Number.isInteger(ctx) && ctx > 0) out.contextLength = ctx;
  const pricing = openrouterPricing(isObj(entry.pricing) ? entry.pricing : {});
  if (pricing !== undefined) out.pricing = pricing;
  const top = isObj(entry.top_provider) ? entry.top_provider : {};
  const maxOut = tokenLimit(top.max_completion_tokens);
  if (maxOut !== undefined) out.maxOutputTokens = maxOut;
  return out;
}

async function fetchOpenrouter(
  o: ProviderCatalogOptions,
  cred: Credential,
): Promise<CatalogModel[]> {
  const body = await getJson(o.fetch, `${trimSlash(o.openrouterBaseUrl)}/models`, {
    Authorization: `Bearer ${secretOf(cred)}`,
  });
  return arr(body.data)
    .map(openrouterModel)
    .filter((m): m is CatalogModel => m !== undefined);
}

function anthropicHeaders(cred: Credential): Record<string, string> {
  if (cred.kind === 'api_key') {
    return { 'x-api-key': cred.apiKey, 'anthropic-version': ANTHROPIC_VERSION };
  }
  return {
    Authorization: `Bearer ${cred.accessToken}`,
    'anthropic-beta': ANTHROPIC_OAUTH_BETA,
    'anthropic-version': ANTHROPIC_VERSION,
  };
}

/** One Anthropic /v1/models entry as a CatalogModel; undefined when it has no id. */
function anthropicModel(e: unknown): CatalogModel | undefined {
  const id = isObj(e) ? str(e.id) : undefined;
  if (id === undefined || !isObj(e)) return undefined;
  const displayName = str(e.display_name) ?? id;
  const m: CatalogModel = { provider: 'anthropic', model: id, displayName };
  const maxOut = tokenLimit(e.max_tokens);
  if (maxOut !== undefined) m.maxOutputTokens = maxOut;
  return m;
}

async function fetchAnthropic(
  o: ProviderCatalogOptions,
  cred: Credential,
): Promise<CatalogModel[]> {
  const base = trimSlash(o.anthropicBaseUrl ?? 'https://api.anthropic.com');
  const headers = anthropicHeaders(cred);
  const out: CatalogModel[] = [];
  let after: string | undefined;
  for (let page = 0; page < ANTHROPIC_MAX_PAGES; page += 1) {
    const q = new URLSearchParams({ limit: String(ANTHROPIC_PAGE_LIMIT) });
    if (after !== undefined) q.set('after_id', after);
    const body = await getJson(o.fetch, `${base}/v1/models?${q.toString()}`, headers);
    for (const e of arr(body.data)) {
      const m = anthropicModel(e);
      if (m !== undefined) out.push(m);
    }
    after = str(body.last_id);
    if (body.has_more !== true || after === undefined) break;
  }
  return out;
}

async function fetchOpenai(o: ProviderCatalogOptions, cred: Credential): Promise<CatalogModel[]> {
  const base = trimSlash(o.openaiBaseUrl ?? 'https://api.openai.com');
  const body = await getJson(o.fetch, `${base}/v1/models`, {
    Authorization: `Bearer ${secretOf(cred)}`,
  });
  const out: CatalogModel[] = [];
  for (const e of arr(body.data)) {
    const id = isObj(e) ? str(e.id) : undefined;
    if (id === undefined || NON_CHAT.test(id)) continue;
    out.push({ provider: 'openai', model: id, displayName: id });
  }
  return out;
}

function fetchModels(
  o: ProviderCatalogOptions,
  provider: Provider,
  cred: Credential,
): Promise<CatalogModel[]> {
  if (provider === 'openrouter') return fetchOpenrouter(o, cred);
  if (provider === 'anthropic') return fetchAnthropic(o, cred);
  return fetchOpenai(o, cred);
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

/** Max output tokens from the cache only (stale entries included). */
function cachedMaxOutput(
  cache: Map<string, Entry>,
  provider: Provider,
  cred: Credential,
  model: string,
): number | undefined {
  const hit = cache.get(`${provider}:${fingerprint(cred)}`);
  return hit?.models.find((m) => m.model === model)?.maxOutputTokens;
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
    maxOutputOf: (provider, cred, model) => cachedMaxOutput(cache, provider, cred, model),
    has: (provider, cred, model) => hasModel(list, provider, cred, model),
  };
}
