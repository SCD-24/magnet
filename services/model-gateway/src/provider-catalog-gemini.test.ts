import { describe, expect, it, vi } from 'vitest';
import { createProviderCatalog } from './provider-catalog.js';
import type { Credential } from './vault.js';

const SECRET = 'AIza-super-secret-key';
const key = (k = SECRET): Credential => ({
  kind: 'api_key',
  apiKey: k,
  keyHint: '',
  connectedAt: 1,
});
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

function setup(responder: (url: string, init: RequestInit) => Response) {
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
    anthropicBaseUrl: 'https://ant.test',
    openaiBaseUrl: 'https://oai.test',
    geminiBaseUrl: 'https://gem.test/v1beta/openai/',
    logger,
  });
  return { catalog, fetchFn, lines };
}

describe('ProviderCatalog gemini', () => {
  it('gemini: lists chat models from GET {base}/models with a bearer key, never in the URL', async () => {
    const ids = [
      'models/gemini-2.5-pro',
      'models/gemini-2.0-flash',
      'models/gemini-embedding-001',
      'models/gemini-2.5-flash-preview-tts',
      'models/gemma-3-27b-it',
      'gemini-3-flash-preview',
    ];
    const { catalog, fetchFn } = setup(() =>
      json({ object: 'list', data: ids.map((id) => ({ id })) }),
    );
    const res = await catalog.list('gemini', key());
    expect(res.degraded).toBe(false);
    expect(res.models).toEqual([
      {
        provider: 'gemini',
        model: 'gemini-2.5-pro',
        displayName: 'gemini-2.5-pro',
        supportsEffort: true,
        contextLength: 1_048_576,
      },
      {
        provider: 'gemini',
        model: 'gemini-2.0-flash',
        displayName: 'gemini-2.0-flash',
        supportsEffort: false,
      },
      {
        provider: 'gemini',
        model: 'gemini-3-flash-preview',
        displayName: 'gemini-3-flash-preview',
        supportsEffort: true,
        contextLength: 1_048_576,
      },
    ]);
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gem.test/v1beta/openai/models');
    expect(url).not.toContain(SECRET);
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${SECRET}`);
  });

  it('gemini: an unusable key degrades as unauthorized and the key is not logged', async () => {
    const { catalog, lines } = setup(() => json({ error: { message: SECRET } }, 401));
    expect(await catalog.list('gemini', key())).toEqual({
      models: [],
      degraded: true,
      unauthorized: true,
    });
    expect(lines.join('')).not.toContain(SECRET);
  });

  it('gemini: capability lookups answer from the id map before any fetch, and no price is invented', () => {
    const { catalog, fetchFn } = setup(() => json({}));
    expect(catalog.supportsEffortOf('gemini', key(), 'gemini-2.5-flash')).toBe(true);
    expect(catalog.supportsEffortOf('gemini', key(), 'gemini-2.0-flash')).toBe(false);
    expect(catalog.contextLengthOf('gemini', key(), 'gemini-2.5-pro')).toBe(1_048_576);
    expect(catalog.priceOf('gemini', key(), 'gemini-2.5-pro')).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
