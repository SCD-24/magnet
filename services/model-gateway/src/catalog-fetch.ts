import type { Provider } from './config.js';
import {
  anthropicEffortMode,
  geminiSupportsEffort,
  geminiSupportsThinkingLevel,
  isGeminiChatModel,
  openaiSupportsEffort,
  staticContextLength,
} from './model-capabilities.js';
import { validateGeminiOrigin } from './providers/gemini-interactions-url.js';
import type { CatalogModel, CatalogPricing, ProviderCatalogOptions } from './provider-catalog.js';
import type { Credential } from './vault.js';

/** Per-request timeout for provider model-list calls. */
export const CATALOG_FETCH_TIMEOUT_MS = 10_000;
const ANTHROPIC_VERSION = '2023-06-01';
const ANTHROPIC_OAUTH_BETA = 'oauth-2025-04-20';
const ANTHROPIC_PAGE_LIMIT = 1000;
const ANTHROPIC_MAX_PAGES = 20;
const TOKENS_PER_MILLION = 1_000_000;
const PRECISION = 12;
const GEMINI_DEFAULT_BASE = 'https://generativelanguage.googleapis.com/v1beta/openai';
const GEMINI_MODEL_PREFIX = 'models/';
const GEMINI_NATIVE_PAGE_SIZE = 200;
const GEMINI_NATIVE_MAX_PAGES = 5;
const NON_CHAT = /embedding|tts|whisper|dall-e|moderation|image|audio|realtime|transcribe/i;

/** A non-2xx or malformed provider reply; carries only the HTTP status. */
export class CatalogFetchError extends Error {
  constructor(readonly status: number | undefined) {
    super('catalog fetch failed');
  }
}

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * The secret a credential presents (api key or access token).
 * @param cred - the credential.
 * @returns its secret; never log or key on it directly.
 */
export function secretOf(cred: Credential): string {
  return cred.kind === 'api_key' ? cred.apiKey : cred.accessToken;
}

const trimSlash = (u: string): string => u.replace(/\/+$/, '');

/**
 * GET a JSON object. A redirect is refused (`redirect: 'error'`): the request carries the user's
 * provider key (`x-api-key`, `Authorization`, `x-goog-api-key`) and must not follow a redirect to
 * another host.
 */
async function getJson(
  doFetch: typeof fetch,
  url: string,
  headers: Record<string, string>,
): Promise<Json> {
  const res = await doFetch(url, {
    method: 'GET',
    headers,
    redirect: 'error',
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

/**
 * Whether an OpenAI credential reaches OpenAI itself: a subscription (ChatGPT backend) or the
 * default / api.openai.com base URL. Any other base (vLLM, other OpenAI-compatible servers) is not.
 * @param openaiBaseUrl - the configured OpenAI base URL, if any.
 * @param cred - the credential.
 * @returns true for first-party OpenAI.
 */
export function isFirstPartyOpenai(openaiBaseUrl: string | undefined, cred: Credential): boolean {
  if (cred.kind === 'subscription' || openaiBaseUrl === undefined) return true;
  try {
    return new URL(openaiBaseUrl).hostname === 'api.openai.com';
  } catch {
    return false;
  }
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
  const ctx = tokenLimit(entry.context_length);
  if (ctx !== undefined) out.contextLength = ctx;
  out.supportsEffort = arr(entry.supported_parameters).includes('reasoning');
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
  const supportsEffort = anthropicEffortMode(id) !== undefined;
  const m: CatalogModel = { provider: 'anthropic', model: id, displayName, supportsEffort };
  const maxOut = tokenLimit(e.max_tokens);
  if (maxOut !== undefined) m.maxOutputTokens = maxOut;
  const ctx = tokenLimit(e.max_input_tokens) ?? staticContextLength('anthropic', id);
  if (ctx !== undefined) m.contextLength = ctx;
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
  const firstParty = isFirstPartyOpenai(o.openaiBaseUrl, cred);
  return arr(body.data)
    .map((e) => openaiModel(e, firstParty))
    .filter((m): m is CatalogModel => m !== undefined);
}

/**
 * One OpenAI(-compatible) /v1/models entry. Effort support and the mapped context window apply
 * to first-party OpenAI only; any base may list `max_model_len` (as vLLM does).
 */
function openaiModel(e: unknown, firstParty: boolean): CatalogModel | undefined {
  const id = isObj(e) ? str(e.id) : undefined;
  if (id === undefined || !isObj(e) || NON_CHAT.test(id)) return undefined;
  const supportsEffort = firstParty && openaiSupportsEffort(id);
  const m: CatalogModel = { provider: 'openai', model: id, displayName: id, supportsEffort };
  const mapped = firstParty ? staticContextLength('openai', id) : undefined;
  const ctx = tokenLimit(e.max_model_len) ?? mapped;
  if (ctx !== undefined) m.contextLength = ctx;
  return m;
}

/** One Gemini `GET /models` entry (ids come as `models/<id>`); undefined for a non-chat model. */
function geminiModel(e: unknown): CatalogModel | undefined {
  const raw = isObj(e) ? str(e.id) : undefined;
  if (raw === undefined) return undefined;
  const id = raw.startsWith(GEMINI_MODEL_PREFIX) ? raw.slice(GEMINI_MODEL_PREFIX.length) : raw;
  if (!isGeminiChatModel(id)) return undefined;
  const m: CatalogModel = { provider: 'gemini', model: id, displayName: id };
  m.supportsEffort = geminiSupportsEffort(id);
  const ctx = staticContextLength('gemini', id);
  if (ctx !== undefined) m.contextLength = ctx;
  return m;
}

/**
 * One entry of Google's native `GET /v1beta/models` list; undefined for a non-chat model or one
 * that lists generation methods without a chat one.
 */
function geminiNativeModel(entry: unknown): CatalogModel | undefined {
  if (!isObj(entry)) return undefined;
  const raw = str(entry.baseModelId) ?? str(entry.name);
  if (raw === undefined) return undefined;
  const id = raw.startsWith(GEMINI_MODEL_PREFIX) ? raw.slice(GEMINI_MODEL_PREFIX.length) : raw;
  if (!isGeminiChatModel(id)) return undefined;
  const methods = arr(entry.supportedGenerationMethods);
  const chat = methods.length === 0 || methods.some((m) => /generate|interaction/i.test(String(m)));
  if (!chat) return undefined;
  const m: CatalogModel = {
    provider: 'gemini',
    model: id,
    displayName: str(entry.displayName) ?? id,
    supportsEffort: geminiSupportsThinkingLevel(id),
  };
  const ctx = tokenLimit(entry.inputTokenLimit) ?? staticContextLength('gemini', id);
  if (ctx !== undefined) m.contextLength = ctx;
  const maxOut = tokenLimit(entry.outputTokenLimit);
  if (maxOut !== undefined) m.maxOutputTokens = maxOut;
  return m;
}

/**
 * Google's native model list (used with the Interactions API). The key goes in the
 * `x-goog-api-key` header only, to the validated origin; a redirect is refused so the header can
 * never follow one to another host.
 */
async function fetchGeminiNative(
  o: ProviderCatalogOptions,
  origin: string,
  cred: Credential,
): Promise<CatalogModel[]> {
  const base = validateGeminiOrigin(origin);
  const headers = { 'x-goog-api-key': secretOf(cred) };
  const out: CatalogModel[] = [];
  let token: string | undefined;
  for (let page = 0; page < GEMINI_NATIVE_MAX_PAGES; page += 1) {
    const q = new URLSearchParams({ pageSize: String(GEMINI_NATIVE_PAGE_SIZE) });
    if (token !== undefined) q.set('pageToken', token);
    const body = await getJson(o.fetch, `${base}/v1beta/models?${q.toString()}`, headers);
    for (const e of arr(body.models)) {
      const m = geminiNativeModel(e);
      if (m !== undefined) out.push(m);
    }
    token = str(body.nextPageToken);
    if (token === undefined) break;
  }
  return out;
}

/** Gemini's model list; the key goes in a header, never the URL. */
async function fetchGemini(o: ProviderCatalogOptions, cred: Credential): Promise<CatalogModel[]> {
  if (o.geminiInteractionsBaseUrl !== undefined) {
    return fetchGeminiNative(o, o.geminiInteractionsBaseUrl, cred);
  }
  const base = trimSlash(o.geminiBaseUrl ?? GEMINI_DEFAULT_BASE);
  const body = await getJson(o.fetch, `${base}/models`, {
    Authorization: `Bearer ${secretOf(cred)}`,
  });
  return arr(body.data)
    .map(geminiModel)
    .filter((m): m is CatalogModel => m !== undefined);
}

/**
 * Fetch one provider's model list with the user's credential.
 * @param o - catalogue options (fetch and base URLs).
 * @param provider - the provider.
 * @param cred - the user's credential.
 * @returns the chat models it lists.
 * @throws CatalogFetchError on a non-2xx or malformed reply.
 */
export function fetchModels(
  o: ProviderCatalogOptions,
  provider: Provider,
  cred: Credential,
): Promise<CatalogModel[]> {
  if (provider === 'openrouter') return fetchOpenrouter(o, cred);
  if (provider === 'anthropic') return fetchAnthropic(o, cred);
  if (provider === 'gemini') return fetchGemini(o, cred);
  return fetchOpenai(o, cred);
}
