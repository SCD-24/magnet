import { describe, expect, it, vi } from 'vitest';
import { createProviderCatalog } from './provider-catalog.js';
import type { Credential } from './vault.js';

const SECRET = 'sk-super-secret-key';
const key = (k = SECRET): Credential => ({
  kind: 'api_key',
  apiKey: k,
  keyHint: '',
  connectedAt: 1,
});
const sub = (): Credential => ({
  kind: 'subscription',
  accessToken: 'oauth-token',
  refreshToken: 'r',
  expiresAt: 1,
  label: 'l',
  connectedAt: 1,
  status: 'active',
});
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

function setup(
  responder: (url: string, init: RequestInit) => Response | Promise<Response>,
  anthropicCacheTtl?: '5m' | '1h',
) {
  let t = 1_000;
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
    responder(String(url), init ?? {}),
  );
  const lines: string[] = [];
  const logger = { warn: (o: object, m: string) => void lines.push(JSON.stringify({ o, m })) };
  const catalog = createProviderCatalog({
    fetch: fetchFn as unknown as typeof fetch,
    now: () => t,
    ttlMs: 100,
    openrouterBaseUrl: 'https://or.test/api/v1/',
    anthropicBaseUrl: 'https://ant.test',
    openaiBaseUrl: 'https://oai.test',
    anthropicCacheTtl,
    logger,
  });
  return { catalog, fetchFn, lines, advance: (ms: number) => void (t += ms) };
}

const orModel = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: `Name ${id}`,
  context_length: 8192,
  pricing: { prompt: '0.000003', completion: '0.000015' },
  architecture: { output_modalities: ['text'] },
  supported_parameters: ['tools', 'temperature'],
  ...over,
});

describe('ProviderCatalog', () => {
  it('openrouter: keeps slug ids, converts pricing, filters non-text and non-tool models', async () => {
    const data = Array.from({ length: 120 }, (_, i) => orModel(`vendor/model-${i}:v`));
    data.push(
      orModel('meta-llama/llama-3.1-70b-instruct'),
      orModel('img/only', { architecture: { output_modalities: ['image'] } }),
      orModel('no/tools', { supported_parameters: ['temperature'] }),
      orModel('anthropic/claude-sonnet-4.6', {
        pricing: {
          prompt: '0.000003',
          completion: '0.000015',
          input_cache_read: '0.0000003',
          input_cache_write: '0.00000375',
          input_cache_write_1h: '0.000006',
        },
      }),
    );
    const { catalog, fetchFn } = setup(() => json({ data }));
    const res = await catalog.list('openrouter', key());
    expect(res.degraded).toBe(false);
    expect(res.models).toHaveLength(122);
    const llama = res.models.find((m) => m.model === 'meta-llama/llama-3.1-70b-instruct');
    expect(llama).toEqual({
      provider: 'openrouter',
      model: 'meta-llama/llama-3.1-70b-instruct',
      displayName: 'Name meta-llama/llama-3.1-70b-instruct',
      contextLength: 8192,
      pricing: { inputPerMillion: 3, outputPerMillion: 15 },
      supportsEffort: false,
    });
    expect(res.models.find((m) => m.model === 'anthropic/claude-sonnet-4.6')?.pricing).toEqual({
      inputPerMillion: 3,
      outputPerMillion: 15,
      cacheReadPerMillion: 0.3,
      cacheWritePerMillion: 3.75,
      cacheWrite1hPerMillion: 6,
    });
    expect(res.models.some((m) => m.model === 'img/only' || m.model === 'no/tools')).toBe(false);
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://or.test/api/v1/models');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${SECRET}`);
  });

  it('priceOf reads only the cache: miss before list, price after, never fetches', async () => {
    const { catalog, fetchFn, advance } = setup(() => json({ data: [orModel('v/m')] }));
    expect(catalog.priceOf('openrouter', key(), 'v/m')).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
    await catalog.list('openrouter', key());
    expect(catalog.priceOf('openrouter', key(), 'v/m')).toEqual({
      inputPerMillion: 3,
      outputPerMillion: 15,
    });
    expect(catalog.priceOf('openrouter', key(), 'other')).toBeUndefined();
    expect(catalog.priceOf('openrouter', key('sk-other'), 'v/m')).toBeUndefined();
    advance(10_000);
    expect(catalog.priceOf('openrouter', key(), 'v/m')).toBeDefined();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  describe('priceOf static fallback', () => {
    it('prices an api_key anthropic model on a cold cache without fetching', () => {
      const { catalog, fetchFn } = setup(() => json({}));
      expect(catalog.priceOf('anthropic', key(), 'claude-haiku-4-5')).toEqual({
        inputPerMillion: 1,
        outputPerMillion: 5,
        cacheReadPerMillion: 0.1,
        cacheWritePerMillion: 1.25,
        cacheWrite1hPerMillion: 2,
      });
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('resolves a dated id, and leaves an unlisted id unpriced', () => {
      const { catalog } = setup(() => json({}));
      expect(catalog.priceOf('anthropic', key(), 'claude-haiku-4-5-20251001')).toMatchObject({
        inputPerMillion: 1,
      });
      expect(catalog.priceOf('anthropic', key(), 'claude-unlisted-9')).toBeUndefined();
    });

    it('prices subscription credentials from the static table, like an api key', () => {
      const { catalog, fetchFn } = setup(() => json({}));
      expect(catalog.priceOf('anthropic', sub(), 'claude-haiku-4-5')).toEqual(
        catalog.priceOf('anthropic', key(), 'claude-haiku-4-5'),
      );
      expect(catalog.priceOf('anthropic', sub(), 'claude-haiku-5-5')).toMatchObject({
        inputPerMillion: expect.any(Number),
        outputPerMillion: expect.any(Number),
      });
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('keeps a live cached price and never statically prices openrouter', async () => {
      const { catalog } = setup(() => json({ data: [orModel('claude-haiku-4-5')] }));
      expect(catalog.priceOf('openrouter', key(), 'claude-haiku-4-5')).toBeUndefined();
      await catalog.list('openrouter', key());
      expect(catalog.priceOf('openrouter', key(), 'claude-haiku-4-5')).toEqual({
        inputPerMillion: 3,
        outputPerMillion: 15,
      });
    });

    it('uses the 1h write price when anthropicCacheTtl is 1h', () => {
      const { catalog } = setup(() => json({}), '1h');
      expect(catalog.priceOf('anthropic', key(), 'claude-haiku-4-5')?.cacheWritePerMillion).toBe(2);
    });
  });

  it('openrouter: maxOutputTokens from top_provider, absent for null or missing', async () => {
    const { catalog } = setup(() =>
      json({
        data: [
          orModel('v/with', { top_provider: { max_completion_tokens: 4096 } }),
          orModel('v/null', { top_provider: { max_completion_tokens: null } }),
          orModel('v/none'),
        ],
      }),
    );
    const { models } = await catalog.list('openrouter', key());
    expect(models.find((m) => m.model === 'v/with')?.maxOutputTokens).toBe(4096);
    for (const id of ['v/null', 'v/none']) {
      expect(models.find((m) => m.model === id)).not.toHaveProperty('maxOutputTokens');
    }
  });

  it('anthropic: maxOutputTokens from max_tokens; maxOutputOf is cache-only', async () => {
    const { catalog, fetchFn } = setup(() =>
      json({ data: [{ id: 'a', max_tokens: 64000 }, { id: 'b' }], has_more: false }),
    );
    expect(catalog.maxOutputOf('anthropic', key(), 'a')).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
    await catalog.list('anthropic', key());
    expect(catalog.maxOutputOf('anthropic', key(), 'a')).toBe(64000);
    expect(catalog.maxOutputOf('anthropic', key(), 'b')).toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('anthropic: pages with after_id while has_more, api key header', async () => {
    const { catalog, fetchFn } = setup((url) =>
      url.includes('after_id=b')
        ? json({ data: [{ id: 'c', display_name: 'C' }], has_more: false, last_id: 'c' })
        : json({
            data: [
              { id: 'a', display_name: 'A' },
              { id: 'b', display_name: 'B' },
            ],
            has_more: true,
            last_id: 'b',
          }),
    );
    const res = await catalog.list('anthropic', key());
    expect(res.models.map((m) => [m.model, m.displayName])).toEqual([
      ['a', 'A'],
      ['b', 'B'],
      ['c', 'C'],
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v1/models?limit=1000');
    expect(init.headers).toEqual({ 'x-api-key': SECRET, 'anthropic-version': '2023-06-01' });
  });

  it('anthropic: oauth credential uses bearer and the beta header', async () => {
    const { catalog, fetchFn } = setup(() => json({ data: [], has_more: false }));
    await catalog.list('anthropic', sub());
    const init = fetchFn.mock.calls[0]?.[1] as RequestInit;
    expect(init.headers).toEqual({
      Authorization: 'Bearer oauth-token',
      'anthropic-beta': 'oauth-2025-04-20',
      'anthropic-version': '2023-06-01',
    });
  });

  it('openai: drops non-chat models', async () => {
    const ids = [
      'gpt-5',
      'o3',
      'text-embedding-3-small',
      'tts-1',
      'whisper-1',
      'dall-e-3',
      'omni-moderation-latest',
      'gpt-image-1',
      'gpt-4o-audio-preview',
      'gpt-4o-realtime-preview',
      'gpt-4o-transcribe',
    ];
    const { catalog } = setup(() => json({ data: ids.map((id) => ({ id })) }));
    const res = await catalog.list('openai', key());
    expect(res.models.map((m) => m.model)).toEqual(['gpt-5', 'o3']);
  });

  it('openai subscription: no fetch, empty and not degraded', async () => {
    const { catalog, fetchFn } = setup(() => json({}));
    expect(await catalog.list('openai', sub())).toEqual({ models: [], degraded: false });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('caches within the TTL and refetches after it', async () => {
    const { catalog, fetchFn, advance } = setup(() => json({ data: [{ id: 'gpt-5' }] }));
    await catalog.list('openai', key());
    advance(99);
    await catalog.list('openai', key());
    expect(fetchFn).toHaveBeenCalledTimes(1);
    advance(2);
    await catalog.list('openai', key());
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('keys the cache per credential', async () => {
    const { catalog, fetchFn } = setup(() => json({ data: [{ id: 'gpt-5' }] }));
    await catalog.list('openai', key('a'));
    await catalog.list('openai', key('b'));
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('single-flights concurrent misses', async () => {
    const { catalog, fetchFn } = setup(() => json({ data: [{ id: 'gpt-5' }] }));
    const results = await Promise.all([
      catalog.list('openai', key()),
      catalog.list('openai', key()),
      catalog.has('openai', key(), 'gpt-5'),
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(results[2]).toBe('yes');
  });

  it('serves the stale list when a refresh fails', async () => {
    let fail = false;
    const { catalog, advance, lines } = setup(() =>
      fail ? json({}, 500) : json({ data: [{ id: 'gpt-5' }] }),
    );
    await catalog.list('openai', key());
    fail = true;
    advance(500);
    const res = await catalog.list('openai', key());
    expect(res).toEqual({
      models: [{ provider: 'openai', model: 'gpt-5', displayName: 'gpt-5', supportsEffort: false }],
      degraded: false,
    });
    expect(lines.join('')).toContain('"status":500');
  });

  it.each([
    ['non-2xx', () => json({}, 503)],
    ['bad json', () => new Response('<html>', { status: 200 })],
    ['network error', () => Promise.reject(new TypeError('fetch failed'))],
  ])('degraded with an empty list when there is no prior list (%s)', async (_n, responder) => {
    const { catalog } = setup(responder);
    expect(await catalog.list('openrouter', key())).toEqual({ models: [], degraded: true });
    expect(await catalog.has('openrouter', key(), 'x')).toBe('unknown');
  });

  it('flags a 401 with no prior list as unauthorized, other failures stay unknown', async () => {
    const { catalog } = setup(() => json({}, 401));
    expect(await catalog.list('anthropic', sub())).toEqual({
      models: [],
      degraded: true,
      unauthorized: true,
    });
    expect(await catalog.has('anthropic', sub(), 'x')).toBe('unauthorized');
  });

  it('has: no for a healthy catalogue without the model, yes when listed', async () => {
    const { catalog } = setup(() => json({ data: [{ id: 'gpt-5' }] }));
    expect(await catalog.has('openai', key(), 'gpt-5')).toBe('yes');
    expect(await catalog.has('openai', key(), 'nope')).toBe('no');
  });

  it('has: a stale cache still answers yes/no rather than unknown', async () => {
    let fail = false;
    const { catalog, advance } = setup(() =>
      fail ? json({}, 503) : json({ data: [{ id: 'gpt-5' }] }),
    );
    await catalog.list('openai', key());
    fail = true;
    advance(500);
    expect(await catalog.has('openai', key(), 'gpt-5')).toBe('yes');
    expect(await catalog.has('openai', key(), 'nope')).toBe('no');
  });

  it('has: a subscription (no model list) is no, never unknown', async () => {
    const { catalog, fetchFn } = setup(() => json({}, 503));
    expect(await catalog.has('openai', sub(), 'gpt-5')).toBe('no');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each(['openrouter', 'anthropic', 'openai'] as const)(
    '%s: the model-list request refuses redirects so the key cannot follow one to another host',
    async (provider) => {
      const { catalog, fetchFn } = setup(() => json({ data: [] }));
      await catalog.list(provider, key());
      expect(fetchFn).toHaveBeenCalled();
      for (const [, init] of fetchFn.mock.calls as [string, RequestInit][]) {
        expect(init.redirect).toBe('error');
      }
    },
  );

  it('anthropic: a redirect (fetch rejects under redirect:error) degrades the list without leaking the key', async () => {
    const { catalog, lines } = setup((_url, init) => {
      if (init.redirect === 'error') throw new TypeError('fetch failed: unexpected redirect');
      return json({ data: [] });
    });
    const res = await catalog.list('anthropic', key());
    expect(res).toEqual({ models: [], degraded: true });
    expect(lines.join('')).not.toContain(SECRET);
  });

  it('never logs the credential', async () => {
    const { catalog, lines } = setup(() => json({}, 401));
    await catalog.list('anthropic', key());
    expect(lines).not.toHaveLength(0);
    expect(lines.join('')).not.toContain(SECRET);
  });
});
