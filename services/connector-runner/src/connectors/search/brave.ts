import type { SearchProvider, SearchResult } from './provider.js';

/** Brave Search API host. */
export const BRAVE_HOST = 'api.search.brave.com';

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function parseBrave(body: string): SearchResult[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  const results = (parsed as { web?: { results?: unknown } } | null)?.web?.results;
  if (!Array.isArray(results)) return [];
  const out: SearchResult[] = [];
  for (const r of results as Record<string, unknown>[]) {
    const url = str(r.url);
    if (url !== '') out.push({ title: str(r.title), url, snippet: str(r.description) });
  }
  return out;
}

/**
 * Create the Brave Search provider (`GET <destination>?q=&count=`; key injected by egress).
 * @returns the provider.
 */
export function createBraveProvider(): SearchProvider {
  return {
    id: 'brave',
    host: BRAVE_HOST,
    buildUrl(destination, query, count) {
      const url = new URL(destination);
      url.searchParams.set('q', query);
      url.searchParams.set('count', String(count));
      return url.href;
    },
    parse: parseBrave,
  };
}
