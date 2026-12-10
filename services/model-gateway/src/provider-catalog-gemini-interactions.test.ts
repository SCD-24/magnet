import { describe, expect, it, vi } from 'vitest';
import { createProviderCatalog } from './provider-catalog.js';
import type { Credential } from './vault.js';

const SECRET = 'AIza-super-secret-key';
const key = (): Credential => ({ kind: 'api_key', apiKey: SECRET, keyHint: '', connectedAt: 1 });
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

function setup(responder: (url: string, init: RequestInit) => Response, origin?: string) {
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
    responder(String(url), init ?? {}),
  );
  const lines: string[] = [];
  const logger = { warn: (o: object, m: string) => void lines.push(JSON.stringify({ o, m })) };
  const catalog = createProviderCatalog({
    fetch: fetchFn as unknown as typeof fetch,
    now: () => 1_000,
    ttlMs: 100,
    openrouterBaseUrl: 'https://or.test/api/v1/',
    geminiBaseUrl: 'https://gem.test/v1beta/openai/',
    geminiInteractionsBaseUrl: origin ?? 'https://generativelanguage.googleapis.com',
    logger,
  });
  return { catalog, fetchFn, lines };
}

const entry = (id: string, extra: Record<string, unknown> = {}) => ({
  name: `models/${id}`,
  baseModelId: id,
  displayName: id,
  supportedGenerationMethods: ['generateContent'],
  ...extra,
});

describe('ProviderCatalog gemini over the Interactions API', () => {
  it('lists chat models from Google GET /v1beta/models with the key in x-goog-api-key only', async () => {
    const { catalog, fetchFn } = setup(() =>
      json({
        models: [
          entry('gemini-4-hydrogen', { inputTokenLimit: 1_048_576, outputTokenLimit: 65_536 }),
          entry('gemini-3.5-flash-lite'),
          entry('gemini-embedding-001', { supportedGenerationMethods: ['embedContent'] }),
          entry('gemini-3.1-flash-live'),
          entry('gemma-3-27b-it'),
          entry('gemini-9-unknown'),
        ],
      }),
    );
    const res = await catalog.list('gemini', key());
    expect(res.degraded).toBe(false);
    expect(res.models).toEqual([
      {
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        displayName: 'gemini-4-hydrogen',
        supportsEffort: true,
        contextLength: 1_048_576,
        maxOutputTokens: 65_536,
      },
      {
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        displayName: 'gemini-3.5-flash-lite',
        supportsEffort: true,
        contextLength: 1_048_576,
      },
      {
        provider: 'gemini',
        model: 'gemini-9-unknown',
        displayName: 'gemini-9-unknown',
        supportsEffort: false,
      },
    ]);
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200');
    expect(url).not.toContain(SECRET);
    expect(init.headers).toEqual({ 'x-goog-api-key': SECRET });
    expect(init.redirect).toBe('error');
  });

  it('follows nextPageToken, at most five pages', async () => {
    const { catalog, fetchFn } = setup((url) =>
      json({ models: [entry(`gemini-4-n${url.length}`)], nextPageToken: 't' }),
    );
    await catalog.list('gemini', key());
    expect(fetchFn).toHaveBeenCalledTimes(5);
    expect(String(fetchFn.mock.calls[1]?.[0])).toContain('pageToken=t');
  });

  it('degrades as unauthorized on a 401 and never logs the key', async () => {
    const { catalog, lines } = setup(() => json({ error: { message: SECRET } }, 401));
    expect(await catalog.list('gemini', key())).toEqual({
      models: [],
      degraded: true,
      unauthorized: true,
    });
    expect(lines.join('')).not.toContain(SECRET);
  });

  it('refuses an origin that is not Google or loopback before sending the key', async () => {
    const { catalog, fetchFn, lines } = setup(() => json({ models: [] }), 'https://evil.test');
    const res = await catalog.list('gemini', key());
    expect(res.degraded).toBe(true);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(lines.join('')).not.toContain(SECRET);
  });

  it('answers capability and price lookups from the id map without a fetch', () => {
    const { catalog, fetchFn } = setup(() => json({}));
    expect(catalog.supportsEffortOf('gemini', key(), 'gemini-4-neon')).toBe(true);
    expect(catalog.supportsEffortOf('gemini', key(), 'gemini-2.5-pro')).toBe(false);
    expect(catalog.contextLengthOf('gemini', key(), 'gemini-4-carbon')).toBe(1_048_576);
    expect(catalog.priceOf('gemini', key(), 'gemini-4-hydrogen')).toMatchObject({
      inputPerMillion: 1.5,
      outputPerMillion: 7.5,
      cacheReadPerMillion: 0.075,
    });
    expect(catalog.priceOf('gemini', key(), 'gemini-9-unknown')).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
