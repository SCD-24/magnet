import { afterEach, describe, expect, it, vi } from 'vitest';
import { anthropicClientOptions } from './anthropic.js';
import type { ProviderAuth } from './types.js';

afterEach(() => vi.unstubAllGlobals());

// A 302 to another host: under `redirect: 'error'` fetch rejects, under 'follow' (the default) it
// re-sends the credential headers to the target, which is recorded in `leaked`.
function stubRedirectingFetch(leaked: string[]): ReturnType<typeof vi.fn> {
  const stub = vi.fn(async (_input: unknown, init?: RequestInit) => {
    if (init?.redirect === 'error') throw new TypeError('fetch failed: unexpected redirect');
    leaked.push(new Headers(init?.headers).get('x-api-key') ?? '');
    return new Response('ok');
  });
  vi.stubGlobal('fetch', stub);
  return stub;
}

describe('anthropicClientOptions fetch', () => {
  it.each<[string, ProviderAuth]>([
    ['api key', { kind: 'api_key', apiKey: 'k' }],
    ['oauth', { kind: 'oauth', accessToken: 't' }],
  ])('refuses redirects, so the %s credential is never re-sent', async (_name, cred) => {
    const leaked: string[] = [];
    const stub = stubRedirectingFetch(leaked);
    const { fetch: f } = anthropicClientOptions(cred) as { fetch: typeof fetch };
    await expect(
      f('https://api.anthropic.com/v1/messages', { headers: { 'X-Api-Key': 'k' } }),
    ).rejects.toThrow(/redirect/);
    expect(stub).toHaveBeenCalledTimes(1);
    expect(stub.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });
    expect(leaked).toEqual([]);
  });
});
