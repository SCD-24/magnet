import type { SearchProvider } from './provider.js';

/** Host of the deterministic test provider. */
export const FAKE_HOST = 'search.fake.test';

/**
 * Deterministic provider for tests: body is `{"hits":[{"t","u","s"}]}`.
 * @returns the provider.
 */
export function createFakeProvider(): SearchProvider {
  return {
    id: 'fake',
    host: FAKE_HOST,
    buildUrl(destination, query, count) {
      return `${destination}?query=${encodeURIComponent(query)}&n=${String(count)}`;
    },
    parse(body) {
      const parsed = JSON.parse(body) as { hits?: { t: string; u: string; s: string }[] };
      return (parsed.hits ?? []).map((h) => ({ title: h.t, url: h.u, snippet: h.s }));
    },
  };
}
