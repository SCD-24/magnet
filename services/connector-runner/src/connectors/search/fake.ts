import type { SearchProvider } from './provider.js';

export const FAKE_HOST = 'search.fake.test';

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
