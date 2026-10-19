import { Code, ConnectError } from '@connectrpc/connect';
import type { Connector } from '../executor.js';
import { getThroughEgress, isFailure } from './egress-util.js';
import type { SearchProvider, SearchResult } from './search/provider.js';

const MAX_RESULTS = 10;
const DEFAULT_COUNT = 10;
const MAX_SNIPPET_CHARS = 300;
const STATUS_OK_MIN = 200;
const STATUS_REDIRECT_MIN = 300;

function invalid(message: string): ConnectError {
  return new ConnectError(message, Code.InvalidArgument);
}

function parseArgs(args: unknown): { query: string; count: number } {
  const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  if (typeof a.query !== 'string' || a.query.trim() === '') throw invalid('query is required');
  const requested = a.count ?? DEFAULT_COUNT;
  if (typeof requested !== 'number' || !Number.isFinite(requested)) {
    throw invalid('count must be a number');
  }
  const count = Math.min(MAX_RESULTS, Math.max(1, Math.floor(requested)));
  return { query: a.query, count };
}

function hostOf(destination: string): string {
  try {
    return new URL(destination).host;
  } catch {
    throw invalid('destination is malformed');
  }
}

function parseResults(provider: SearchProvider, body: string): SearchResult[] | undefined {
  try {
    return provider
      .parse(body)
      .slice(0, MAX_RESULTS)
      .map((r) => ({ title: r.title, url: r.url, snippet: r.snippet.slice(0, MAX_SNIPPET_CHARS) }));
  } catch {
    return undefined;
  }
}

/**
 * Create the web_search connector for one provider. Only malformed requests throw; upstream
 * failures are successful results (`{error}`).
 * @param provider - the configured search provider.
 * @returns a connector whose result is `{query, results}`.
 */
export function createWebSearchConnector(provider: SearchProvider): Connector {
  return {
    async execute(input) {
      if (hostOf(input.destination) !== provider.host) {
        throw invalid('destination host must be the search provider host');
      }
      const { query, count } = parseArgs(input.arguments);
      const url = provider.buildUrl(input.destination, query, count);
      const res = await getThroughEgress(input, url, { accept: 'application/json' });
      if (isFailure(res)) return res;
      if (res.status < STATUS_OK_MIN || res.status >= STATUS_REDIRECT_MIN) {
        return { error: `upstream_${String(res.status)}`, status: res.status };
      }
      const results = parseResults(provider, res.body.toString('utf8'));
      return results === undefined ? { error: 'bad_response' } : { query, results };
    },
  };
}
