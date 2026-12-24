import {
  GEMINI_DEFAULT_BASE,
  GEMINI_MODEL_PREFIX,
  GEMINI_NATIVE_MAX_PAGES,
  GEMINI_NATIVE_PAGE_SIZE,
  arr,
  getJson,
  isObj,
  perMillion,
  str,
  tokenLimit,
  trimSlash,
} from './catalog-fetch.js';
import type { Json } from './catalog-fetch.js';
import type { Provider } from './config.js';
import { validateGeminiOrigin } from './providers/gemini-interactions-url.js';
import type { CatalogModel, CatalogPricing, ProviderCatalogOptions } from './provider-catalog.js';
import type { Credential } from './vault.js';

const EMBEDDING_ID = /embedding/i;
const GEMINI_EMBED_METHOD = /embed/i;

function dedupe(models: CatalogModel[]): CatalogModel[] {
  const seen = new Set<string>();
  return models.filter((m) => {
    if (seen.has(m.model)) return false;
    seen.add(m.model);
    return true;
  });
}

function stripGeminiPrefix(raw: string): string {
  return raw.startsWith(GEMINI_MODEL_PREFIX) ? raw.slice(GEMINI_MODEL_PREFIX.length) : raw;
}

function openaiEmbeddingModel(entry: unknown): CatalogModel | undefined {
  if (!isObj(entry)) return undefined;
  const id = str(entry.id);
  if (id === undefined || !EMBEDDING_ID.test(id)) return undefined;
  const out: CatalogModel = { provider: 'openai', model: id, displayName: id };
  const ctx = tokenLimit(entry.max_model_len);
  if (ctx !== undefined) out.contextLength = ctx;
  return out;
}

async function fetchOpenaiEmbeddings(
  o: ProviderCatalogOptions,
  apiKey: string,
): Promise<CatalogModel[]> {
  const base = trimSlash(o.openaiBaseUrl ?? 'https://api.openai.com');
  const body = await getJson(o.fetch, `${base}/v1/models`, {
    Authorization: `Bearer ${apiKey}`,
  });
  return arr(body.data)
    .map(openaiEmbeddingModel)
    .filter((m): m is CatalogModel => m !== undefined);
}

function openrouterEmbeddingPricing(price: Json): CatalogPricing | undefined {
  const input = perMillion(price.prompt);
  if (input === undefined) return undefined;
  return { inputPerMillion: input, outputPerMillion: 0 };
}

function openrouterEmbeddingModel(entry: unknown): CatalogModel | undefined {
  if (!isObj(entry)) return undefined;
  const id = str(entry.id);
  if (id === undefined) return undefined;
  const out: CatalogModel = {
    provider: 'openrouter',
    model: id,
    displayName: str(entry.name) ?? id,
  };
  const ctx = tokenLimit(entry.context_length);
  if (ctx !== undefined) out.contextLength = ctx;
  const pricing = openrouterEmbeddingPricing(isObj(entry.pricing) ? entry.pricing : {});
  if (pricing !== undefined) out.pricing = pricing;
  return out;
}

async function fetchOpenrouterEmbeddings(
  o: ProviderCatalogOptions,
  apiKey: string,
): Promise<CatalogModel[]> {
  const body = await getJson(o.fetch, `${trimSlash(o.openrouterBaseUrl)}/embeddings/models`, {
    Authorization: `Bearer ${apiKey}`,
  });
  return arr(body.data)
    .map(openrouterEmbeddingModel)
    .filter((m): m is CatalogModel => m !== undefined);
}

function geminiCompatEmbeddingModel(entry: unknown): CatalogModel | undefined {
  if (!isObj(entry)) return undefined;
  const raw = str(entry.id);
  if (raw === undefined) return undefined;
  const id = stripGeminiPrefix(raw);
  if (!EMBEDDING_ID.test(id)) return undefined;
  return { provider: 'gemini', model: id, displayName: id };
}

function geminiNativeEmbeddingModel(entry: unknown): CatalogModel | undefined {
  if (!isObj(entry)) return undefined;
  const raw = str(entry.baseModelId) ?? str(entry.name);
  if (raw === undefined) return undefined;
  const id = stripGeminiPrefix(raw);
  const methods = arr(entry.supportedGenerationMethods);
  const supportsEmbed =
    methods.length > 0
      ? methods.some((m) => GEMINI_EMBED_METHOD.test(String(m)))
      : EMBEDDING_ID.test(id);
  if (!supportsEmbed) return undefined;
  const out: CatalogModel = {
    provider: 'gemini',
    model: id,
    displayName: str(entry.displayName) ?? id,
  };
  const ctx = tokenLimit(entry.inputTokenLimit);
  if (ctx !== undefined) out.contextLength = ctx;
  return out;
}

async function fetchGeminiNativeEmbeddings(
  o: ProviderCatalogOptions,
  origin: string,
  apiKey: string,
): Promise<CatalogModel[]> {
  const base = validateGeminiOrigin(origin);
  const headers = { 'x-goog-api-key': apiKey };
  const out: CatalogModel[] = [];
  let token: string | undefined;
  for (let page = 0; page < GEMINI_NATIVE_MAX_PAGES; page += 1) {
    const q = new URLSearchParams({ pageSize: String(GEMINI_NATIVE_PAGE_SIZE) });
    if (token !== undefined) q.set('pageToken', token);
    const body = await getJson(o.fetch, `${base}/v1beta/models?${q.toString()}`, headers);
    for (const e of arr(body.models)) {
      const m = geminiNativeEmbeddingModel(e);
      if (m !== undefined) out.push(m);
    }
    token = str(body.nextPageToken);
    if (token === undefined) break;
  }
  return out;
}

async function fetchGeminiEmbeddings(
  o: ProviderCatalogOptions,
  apiKey: string,
): Promise<CatalogModel[]> {
  if (o.geminiInteractionsBaseUrl !== undefined) {
    return fetchGeminiNativeEmbeddings(o, o.geminiInteractionsBaseUrl, apiKey);
  }
  const base = trimSlash(o.geminiBaseUrl ?? GEMINI_DEFAULT_BASE);
  const body = await getJson(o.fetch, `${base}/models`, { Authorization: `Bearer ${apiKey}` });
  return arr(body.data)
    .map(geminiCompatEmbeddingModel)
    .filter((m): m is CatalogModel => m !== undefined);
}

export async function fetchEmbeddingModels(
  o: ProviderCatalogOptions,
  provider: Provider,
  cred: Credential,
): Promise<CatalogModel[]> {
  if (cred.kind !== 'api_key' || provider === 'anthropic') return [];
  if (provider === 'openrouter') return dedupe(await fetchOpenrouterEmbeddings(o, cred.apiKey));
  if (provider === 'gemini') return dedupe(await fetchGeminiEmbeddings(o, cred.apiKey));
  return dedupe(await fetchOpenaiEmbeddings(o, cred.apiKey));
}
