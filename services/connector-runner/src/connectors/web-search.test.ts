import { describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import { ExecuteRequestSchema } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import { configSchema } from '../config.js';
import { EgressAbortedError } from '../egress-client.js';
import type { EgressInit, EgressResponse } from '../egress-client.js';
import { createExecuteHandler } from '../executor.js';
import type { ConnectorInput } from '../executor.js';
import { defaultRegistry } from '../registry.js';
import { createBraveProvider } from './search/brave.js';
import { createFakeProvider } from './search/fake.js';
import { createWebSearchConnector } from './web-search.js';

const BRAVE_DEST = 'https://api.search.brave.com/res/v1/web/search';
const MAX_RESULTS = 10;
const SNIPPET_CAP = 300;
const ID = '01HZ0000000000000000000000';

const braveFixture = {
  type: 'search',
  web: {
    results: Array.from({ length: 14 }, (_, i) => ({
      title: `Title ${String(i)}`,
      url: `https://site${String(i)}.test/`,
      description: i === 0 ? 'd'.repeat(500) : `Snippet ${String(i)}`,
      age: 'x',
    })),
  },
};

function inputFor(
  destination: string,
  respond: () => EgressResponse,
  seen: { url?: string; init?: EgressInit } = {},
): ConnectorInput {
  return {
    toolRef: 'web_search@1:search',
    action: 'search',
    arguments: { query: 'cats & dogs', count: 10 },
    rawArguments: new Uint8Array(),
    requestBody: new Uint8Array(),
    method: 'GET',
    destination,
    credentialHandle: 'web-search',
    executionToken: 'tok',
    egressFetch: (url, init) => {
      seen.url = url;
      seen.init = init;
      return Promise.resolve(respond());
    },
  };
}

const ok = (body: unknown): EgressResponse => ({
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify(body)),
});

describe('web_search connector', () => {
  it('parses the Brave fixture into <=10 results with capped snippets', async () => {
    const seen: { url?: string; init?: EgressInit } = {};
    const connector = createWebSearchConnector(createBraveProvider());
    const out = (await connector.execute(inputFor(BRAVE_DEST, () => ok(braveFixture), seen))) as {
      query: string;
      results: { title: string; url: string; snippet: string }[];
    };
    expect(out.query).toBe('cats & dogs');
    expect(out.results).toHaveLength(MAX_RESULTS);
    expect(out.results[0]?.snippet).toHaveLength(SNIPPET_CAP);
    expect(out.results[1]).toEqual({
      title: 'Title 1',
      url: 'https://site1.test/',
      snippet: 'Snippet 1',
    });
    const sent = new URL(seen.url ?? '');
    expect(sent.origin + sent.pathname).toBe(BRAVE_DEST);
    expect(sent.searchParams.get('q')).toBe('cats & dogs');
    expect(sent.searchParams.get('count')).toBe('10');
    expect(JSON.stringify(seen.init?.headers ?? {}).toLowerCase()).not.toContain('token');
  });

  it('refuses a destination host other than the provider host', async () => {
    const connector = createWebSearchConnector(createBraveProvider());
    const p = Promise.resolve(
      connector.execute(inputFor('https://evil.test/res/v1/web/search', () => ok(braveFixture))),
    );
    const err = await p.catch((e: unknown) => ConnectError.from(e));
    expect(err).toBeInstanceOf(ConnectError);
    expect((err as ConnectError).code).toBe(Code.InvalidArgument);
  });

  it('returns egress refusals as successful {error} results', async () => {
    const connector = createWebSearchConnector(createBraveProvider());
    const forbidden: EgressResponse = {
      status: 403,
      headers: {},
      body: Buffer.from('{"reason":"credential_host_mismatch"}'),
    };
    expect(await connector.execute(inputFor(BRAVE_DEST, () => forbidden))).toEqual({
      error: 'credential_host_mismatch',
    });
  });

  it('maps an aborted transfer to upstream_aborted and a proxy 504 reason to {error}', async () => {
    const connector = createWebSearchConnector(createBraveProvider());
    const aborted = { ...inputFor(BRAVE_DEST, () => ok({})) };
    aborted.egressFetch = () => Promise.reject(new EgressAbortedError());
    expect(await connector.execute(aborted)).toEqual({ error: 'upstream_aborted' });
    const gw: EgressResponse = {
      status: 504,
      headers: {},
      body: Buffer.from('{"reason":"upstream_timeout"}'),
    };
    expect(await connector.execute(inputFor(BRAVE_DEST, () => gw))).toEqual({
      error: 'upstream_timeout',
    });
  });

  it('works with the deterministic fake provider', async () => {
    const fake = createFakeProvider();
    const connector = createWebSearchConnector(fake);
    const body = { hits: [{ t: 'A', u: 'https://a.test/', s: 'sa' }] };
    const out = await connector.execute(inputFor(`https://${fake.host}/q`, () => ok(body)));
    expect(out).toEqual({
      query: 'cats & dogs',
      results: [{ title: 'A', url: 'https://a.test/', snippet: 'sa' }],
    });
  });
});

describe('WEB_SEARCH_PROVIDER registry', () => {
  const logger = createLogger('t', 'silent');
  const request = (toolRef: string): ReturnType<typeof create<typeof ExecuteRequestSchema>> =>
    create(ExecuteRequestSchema, {
      executionToken: 'tok',
      toolRef,
      decisionId: ID,
      requestId: ID,
      taskId: ID,
      agentId: ID,
      userId: ID,
      method: 'GET',
      destination: BRAVE_DEST,
    });

  it('parses brave, treats empty/unset as disabled and rejects others', () => {
    expect(configSchema.parse({ WEB_SEARCH_PROVIDER: 'brave' }).WEB_SEARCH_PROVIDER).toBe('brave');
    expect(configSchema.parse({ WEB_SEARCH_PROVIDER: '' }).WEB_SEARCH_PROVIDER).toBeUndefined();
    expect(configSchema.parse({}).WEB_SEARCH_PROVIDER).toBeUndefined();
    expect(configSchema.safeParse({ WEB_SEARCH_PROVIDER: 'bing' }).success).toBe(false);
  });

  it('always registers web_fetch; web_search only when the provider is set', () => {
    const off = defaultRegistry(configSchema.parse({}));
    expect([...off.keys()].sort()).toEqual([
      'http',
      'linkedin_jobs',
      'mcp',
      'resolve_link',
      'secrets',
      'web_fetch',
    ]);
    const on = defaultRegistry(configSchema.parse({ WEB_SEARCH_PROVIDER: 'brave' }));
    expect([...on.keys()].sort()).toEqual([
      'http',
      'linkedin_jobs',
      'mcp',
      'resolve_link',
      'secrets',
      'web_fetch',
      'web_search',
    ]);
  });

  it('answers web_search@1:search with FailedPrecondition no_connector when unset', async () => {
    const execute = createExecuteHandler({
      connectors: defaultRegistry(configSchema.parse({})),
      logger,
      egressProxyUrl: 'http://127.0.0.1:1',
    });
    const err = await execute(request('web_search@1:search')).catch((e: unknown) =>
      ConnectError.from(e),
    );
    expect((err as ConnectError).code).toBe(Code.FailedPrecondition);
    expect((err as ConnectError).rawMessage).toBe('no_connector');
  });
});
