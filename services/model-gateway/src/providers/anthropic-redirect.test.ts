import { afterEach, describe, expect, it, vi } from 'vitest';
import { anthropicClientOptions } from './anthropic.js';
import type { ProviderAuth } from './types.js';

const URL = 'https://api.anthropic.com/v1/messages';

describe('anthropicClientOptions fetch', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each<[string, ProviderAuth]>([
    ['oauth', { kind: 'oauth', accessToken: 't' }],
    ['api key', { kind: 'api_key', apiKey: 'k' }],
  ])('%s: refuses redirects so the credential cannot follow one to another host', async (_n, a) => {
    // Emulates fetch on a 302: `redirect: 'error'` rejects, any other mode would resend the
    // credential header to the redirect target.
    const fetchMock = vi.fn((_input: unknown, init?: RequestInit) => {
      if (init?.redirect === 'error') {
        return Promise.reject(new TypeError('fetch failed: unexpected redirect'));
      }
      return Promise.resolve(new Response('{}'));
    });
    vi.stubGlobal('fetch', fetchMock);
    const sdkFetch = anthropicClientOptions(a).fetch as typeof fetch;
    // The SDK passes no `redirect`; a caller-supplied `follow` must not win either.
    await expect(sdkFetch(URL, { method: 'POST' })).rejects.toThrow(/redirect/);
    await expect(sdkFetch(URL, { method: 'POST', redirect: 'follow' })).rejects.toThrow(/redirect/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
