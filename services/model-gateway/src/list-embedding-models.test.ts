import { Code, ConnectError } from '@connectrpc/connect';
import type { ListEmbeddingModelsRequest } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import type { GenerateDeps } from './deps.js';
import { toDoc } from './generate.test.helpers.js';
import type { Stored } from './generate.test.helpers.js';
import { createListEmbeddingModels } from './list-embedding-models.js';
import { createProviderCatalog } from './provider-catalog.js';
import type { Credential } from './vault.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const key = (apiKey = 'k'): Credential => ({
  kind: 'api_key',
  apiKey,
  keyHint: 'k',
  connectedAt: 1,
});
const sub: Credential = {
  kind: 'subscription',
  accessToken: 'a',
  refreshToken: 'r',
  expiresAt: Number.MAX_SAFE_INTEGER,
  label: 'l',
  connectedAt: 1,
  status: 'active',
};
const reqOf = (userId = ID): ListEmbeddingModelsRequest =>
  ({ userId }) as ListEmbeddingModelsRequest;

function makeDeps(creds: Record<string, Stored>, over: Partial<GenerateDeps> = {}) {
  const warn = vi.fn();
  const map = new Map(Object.entries(creds));
  const store = {
    getConnection: vi.fn(async (u: string, p: string) => toDoc(map.get(`${u}/${p}`))),
  };
  const embed = vi.fn();
  const adapters = {
    anthropic: { generate: vi.fn(), verify: vi.fn() },
    openai: { generate: vi.fn(), verify: vi.fn(), embed },
    openrouter: { generate: vi.fn(), verify: vi.fn(), embed },
    gemini: { generate: vi.fn(), verify: vi.fn(), embed },
    chatgpt: { generate: vi.fn(), verify: vi.fn() },
  };
  const d = {
    store,
    adapters,
    oauth: {},
    subscriptionProviders: ['openai', 'anthropic'],
    defaults: { frontier: [], cheap: [] },
    allowlist: new Set<string>(),
    sleep: vi.fn(async () => undefined),
    logger: { info: vi.fn(), warn },
    ...over,
  } as unknown as GenerateDeps;
  return { d, warn, store };
}

describe('ListEmbeddingModels', () => {
  it('fetches live embedding models from OpenAI, OpenRouter, and native Gemini', async () => {
    const calls: string[] = [];
    const doFetch = vi.fn(async (url: string) => {
      calls.push(url);
      if (url === 'https://oai.test/v1/models') {
        return Response.json({
          data: [
            { id: 'gpt-4o' },
            { id: 'text-embedding-3-small' },
            { id: 'text-embedding-3-large', max_model_len: 8191 },
            { id: 'whisper-1' },
          ],
        });
      }
      if (url === 'https://or.test/embeddings/models') {
        return Response.json({
          data: [
            {
              id: 'openai/text-embedding-3-small',
              name: 'OpenAI: Text Embedding 3 Small',
              context_length: 8191,
              pricing: { prompt: '0.00000002' },
            },
            {
              id: 'qwen/qwen3-embedding-8b',
              name: 'Qwen3 Embedding 8B',
              context_length: 32768,
            },
          ],
        });
      }
      if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models')) {
        return Response.json({
          models: [
            {
              name: 'models/gemini-2.5-pro',
              displayName: 'Gemini 2.5 Pro',
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/gemini-embedding-001',
              displayName: 'Gemini Embedding 001',
              inputTokenLimit: 2048,
              supportedGenerationMethods: ['embedContent'],
            },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    });
    const catalog = createProviderCatalog({
      fetch: doFetch as unknown as typeof fetch,
      now: () => 1_000,
      openaiBaseUrl: 'https://oai.test',
      openrouterBaseUrl: 'https://or.test',
      geminiInteractionsBaseUrl: 'https://generativelanguage.googleapis.com',
      logger: { warn: vi.fn() },
    });
    const { d } = makeDeps(
      {
        [`${ID}/openai`]: key('sk-oai'),
        [`${ID}/openrouter`]: key('sk-or'),
        [`${ID}/gemini`]: key('sk-gem'),
        [`${ID}/anthropic`]: key('sk-ant'),
      },
      { catalog },
    );

    const res = await createListEmbeddingModels(d)(reqOf());
    expect(res.degraded).toBe(false);
    expect(res.models).toEqual([
      {
        provider: 'openai',
        model: 'text-embedding-3-small',
        displayName: 'text-embedding-3-small',
      },
      {
        provider: 'openai',
        model: 'text-embedding-3-large',
        displayName: 'text-embedding-3-large',
        contextLength: 8191,
      },
      {
        provider: 'openrouter',
        model: 'openai/text-embedding-3-small',
        displayName: 'OpenAI: Text Embedding 3 Small',
        contextLength: 8191,
        pricing: { inputPerMillion: 0.02, outputPerMillion: 0 },
      },
      {
        provider: 'openrouter',
        model: 'qwen/qwen3-embedding-8b',
        displayName: 'Qwen3 Embedding 8B',
        contextLength: 32768,
      },
      {
        provider: 'gemini',
        model: 'gemini-embedding-001',
        displayName: 'Gemini Embedding 001',
        contextLength: 2048,
      },
    ]);
    expect(calls).toHaveLength(3);
  });

  it('supports OpenAI-compatible Gemini model listing when native URL is unset', async () => {
    const doFetch = vi.fn(async () =>
      Response.json({
        data: [{ id: 'models/gemini-2.5-flash' }, { id: 'models/text-embedding-004' }],
      }),
    );
    const catalog = createProviderCatalog({
      fetch: doFetch as unknown as typeof fetch,
      now: () => 1_000,
      openrouterBaseUrl: 'https://or.test',
      geminiBaseUrl: 'https://gem-compat.test/v1beta/openai',
      logger: { warn: vi.fn() },
    });
    const { d } = makeDeps({ [`${ID}/gemini`]: key('sk-gem') }, { catalog });
    const res = await createListEmbeddingModels(d)(reqOf());
    expect(res.models).toEqual([
      { provider: 'gemini', model: 'text-embedding-004', displayName: 'text-embedding-004' },
    ]);
  });

  it('skips subscription-only providers and caches live responses', async () => {
    let now = 1_000;
    const doFetch = vi.fn(async () => Response.json({ data: [{ id: 'text-embedding-3-small' }] }));
    const catalog = createProviderCatalog({
      fetch: doFetch as unknown as typeof fetch,
      now: () => now,
      ttlMs: 60_000,
      openaiBaseUrl: 'https://oai.test',
      openrouterBaseUrl: 'https://or.test',
      logger: { warn: vi.fn() },
    });
    const { d: subOnly } = makeDeps({ [`${ID}/openai`]: sub }, { catalog });
    expect(await createListEmbeddingModels(subOnly)(reqOf())).toEqual({
      models: [],
      degraded: false,
    });
    expect(doFetch).not.toHaveBeenCalled();

    const { d: withKey } = makeDeps({ [`${ID}/openai`]: key('sk-oai') }, { catalog });
    const handler = createListEmbeddingModels(withKey);
    await handler(reqOf());
    now += 10_000;
    await handler(reqOf());
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it('marks degraded when a provider fetch fails and keeps models from healthy providers', async () => {
    const doFetch = vi.fn(async (url: string) => {
      if (url.startsWith('https://oai.test')) return new Response('boom', { status: 502 });
      return Response.json({ data: [{ id: 'openai/text-embedding-3-small', name: 'Small' }] });
    });
    const catalog = createProviderCatalog({
      fetch: doFetch as unknown as typeof fetch,
      now: () => 1_000,
      openaiBaseUrl: 'https://oai.test',
      openrouterBaseUrl: 'https://or.test',
      logger: { warn: vi.fn() },
    });
    const { d } = makeDeps(
      { [`${ID}/openai`]: key('sk-oai'), [`${ID}/openrouter`]: key('sk-or') },
      { catalog },
    );
    const res = await createListEmbeddingModels(d)(reqOf());
    expect(res.degraded).toBe(true);
    expect(res.models.map((m) => `${m.provider}:${m.model}`)).toEqual([
      'openrouter:openai/text-embedding-3-small',
    ]);
  });

  it('rejects malformed user_id before touching Vault and maps Vault errors to Unavailable', async () => {
    const { d, store } = makeDeps({});
    const bad = await createListEmbeddingModels(d)(reqOf('nope')).catch((e: unknown) => e);
    expect((bad as ConnectError).code).toBe(Code.InvalidArgument);
    expect(store.getConnection).not.toHaveBeenCalled();

    store.getConnection.mockRejectedValue(new Error('vault sealed'));
    const outage = await createListEmbeddingModels(d)(reqOf()).catch((e: unknown) => e);
    expect((outage as ConnectError).code).toBe(Code.Unavailable);
    expect((outage as ConnectError).message).not.toContain('sealed');
  });
});
