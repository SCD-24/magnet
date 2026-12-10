import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { ProviderConnections } from '@magnet/guard-proto';
import {
  PutWebSearchApiKeyResponse,
  WEB_SEARCH_MAX_KEY_LENGTH,
  WEB_SEARCH_PUT_FIXTURE,
  WebSearchStatus,
} from '@magnet/api-contract';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const rpc = {
  listConnections: vi.fn(),
  putApiKey: vi.fn(),
  startSubscriptionLink: vi.fn(),
  completeSubscriptionLink: vi.fn(),
  deleteConnection: vi.fn(),
};
const client = rpc as unknown as Client<typeof ProviderConnections>;
const servers: HttpServer[] = [];
let withClient: string;
let withoutClient: string;
let withSearch: string;
let searchWithoutClient: string;

async function serve(
  providerConnections?: Client<typeof ProviderConnections>,
  webSearchProvider?: string,
): Promise<string> {
  const server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: 'user-a' }, 'agent-a'),
      agents: stubAgents(() => ({ agents: [] })),
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
      ...(providerConnections ? { providerConnections } : {}),
      ...(webSearchProvider ? { webSearchProvider } : {}),
    }),
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

/** The model providers, in the order the listing returns them. */
const ORDER = ['anthropic', 'openai', 'openrouter', 'gemini'];
const headers = { authorization: 'Bearer good-a', 'content-type': 'application/json' };
const conn = {
  provider: 'openai',
  authKind: 'api_key',
  keyHint: 'abcd',
  connectedAt: '2025-01-01T00:00:00Z',
  status: 'active',
  hasApiKey: true,
  hasSubscription: false,
  authMode: 'api_key',
};
const row = {
  provider: 'openai',
  connected: true,
  authKind: 'api_key',
  keyHint: 'abcd',
  status: 'active',
  connectedAt: '2025-01-01T00:00:00Z',
  hasApiKey: true,
  hasSubscription: false,
  authMode: 'api_key',
};

const call = (method: string, path: string, body?: unknown, base = withClient) =>
  fetch(`${base}/v1/model-providers${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

beforeAll(async () => {
  withClient = await serve(client);
  withoutClient = await serve();
  withSearch = await serve(client, 'brave');
  searchWithoutClient = await serve(undefined, 'brave');
});

afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

describe('GET /v1/model-providers', () => {
  it('lists all four providers in order with availability', async () => {
    rpc.listConnections.mockResolvedValueOnce({
      connections: [conn],
      subscriptionProviders: ['anthropic', 'openrouter', 'gemini'],
    });
    const res = await call('GET', '');
    expect(res.status).toBe(200);
    const empty = {
      authKind: null,
      keyHint: null,
      status: null,
      connectedAt: null,
      hasApiKey: false,
      hasSubscription: false,
      authMode: null,
    };
    expect(await res.json()).toEqual({
      providers: [
        { provider: 'anthropic', connected: false, ...empty, subscriptionAvailable: true },
        { ...row, subscriptionAvailable: false },
        { provider: 'openrouter', connected: false, ...empty, subscriptionAvailable: false },
        { provider: 'gemini', connected: false, ...empty, subscriptionAvailable: false },
      ],
      webSearch: { available: false, connected: false, keyHint: null },
    });
    expect(rpc.listConnections).toHaveBeenLastCalledWith({ userId: 'user-a' });
  });

  it('never lists typesafe even when the gateway returns a typesafe connection', async () => {
    rpc.listConnections.mockResolvedValueOnce({
      connections: [{ ...conn, provider: 'typesafe' }, conn],
      subscriptionProviders: [],
    });
    const body = (await (await call('GET', '')).json()) as { providers: { provider: string }[] };
    expect(body.providers.map((p) => p.provider)).toEqual(ORDER);
  });

  it('reports subscriptionAvailable false for anthropic when the gateway omits it', async () => {
    rpc.listConnections.mockResolvedValueOnce({ connections: [], subscriptionProviders: [] });
    const json = (await (await call('GET', '')).json()) as {
      providers: { provider: string; subscriptionAvailable: boolean }[];
    };
    expect(json.providers[0]).toMatchObject({
      provider: 'anthropic',
      subscriptionAvailable: false,
    });
  });

  it('reports a needs_reauth subscription row that still has an api key', async () => {
    const stale = {
      ...conn,
      provider: 'anthropic',
      authKind: 'subscription',
      status: 'needs_reauth',
      hasSubscription: true,
      authMode: 'subscription',
    };
    rpc.listConnections.mockResolvedValueOnce({
      connections: [stale],
      subscriptionProviders: ['anthropic'],
    });
    const json = (await (await call('GET', '')).json()) as { providers: unknown[] };
    expect(json.providers[0]).toMatchObject({
      status: 'needs_reauth',
      hasApiKey: true,
      hasSubscription: true,
      authMode: 'subscription',
    });
  });

  it('reports web search as available with the key hint only', async () => {
    const wsConn = { ...conn, provider: 'web-search', keyHint: 'wxyz' };
    rpc.listConnections.mockResolvedValueOnce({ connections: [wsConn], subscriptionProviders: [] });
    const res = await call('GET', '', undefined, withSearch);
    const json = (await res.json()) as { webSearch: unknown; providers: unknown[] };
    expect(json.webSearch).toEqual({ available: true, connected: true, keyHint: 'wxyz' });
    expect(WebSearchStatus.safeParse(json.webSearch).success).toBe(true);
    expect(json.providers).toHaveLength(4);
  });

  it('reports web search available when the provider is set and the gateway client exists', async () => {
    rpc.listConnections.mockResolvedValueOnce({ connections: [], subscriptionProviders: [] });
    const res = await call('GET', '', undefined, withSearch);
    const json = (await res.json()) as { webSearch: { available: boolean } };
    expect(json.webSearch.available).toBe(true);
  });

  it('reports web search unavailable when the provider is unset even with a client', async () => {
    rpc.listConnections.mockResolvedValueOnce({ connections: [conn], subscriptionProviders: [] });
    const res = await call('GET', '');
    const json = (await res.json()) as { webSearch: { available: boolean } };
    expect(json.webSearch.available).toBe(false);
  });

  it('never reports web search available when the provider is set but there is no client', async () => {
    const calls = rpc.listConnections.mock.calls.length;
    const res = await call('GET', '', undefined, searchWithoutClient);
    expect(res.status).toBe(503);
    expect(await res.json()).not.toHaveProperty('webSearch');
    expect(rpc.listConnections.mock.calls.length).toBe(calls);
  });

  it('reports available but not connected when the caller has no key', async () => {
    rpc.listConnections.mockResolvedValueOnce({ connections: [conn], subscriptionProviders: [] });
    const res = await call('GET', '', undefined, withSearch);
    const json = (await res.json()) as { webSearch: unknown };
    expect(json.webSearch).toEqual({ available: true, connected: false, keyHint: null });
  });
});

describe('mutations', () => {
  it('PUT api-key stores the key for the caller, ignoring a body userId', async () => {
    rpc.putApiKey.mockResolvedValueOnce({ connection: conn });
    rpc.listConnections.mockResolvedValueOnce({
      connections: [conn],
      subscriptionProviders: ['openai'],
    });
    const res = await call('PUT', '/openai/api-key', { apiKey: 'sk-secret', userId: 'evil' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ...row, subscriptionAvailable: true });
    expect(rpc.putApiKey).toHaveBeenLastCalledWith({
      userId: 'user-a',
      provider: 'openai',
      apiKey: 'sk-secret',
    });
  });

  it('PUT api-key stores a Gemini key as an api-key-only row, no subscription offered', async () => {
    const gem = { ...conn, provider: 'gemini', keyHint: 'wxyz' };
    rpc.putApiKey.mockResolvedValueOnce({ connection: gem });
    const subscriptionProviders = ['anthropic', 'openai', 'gemini'];
    rpc.listConnections.mockResolvedValueOnce({ connections: [gem], subscriptionProviders });
    const res = await call('PUT', '/gemini/api-key', { apiKey: 'AIza-secret-wxyz' });
    const text = await res.text();
    expect(res.status).toBe(200);
    const expected = { ...row, provider: 'gemini', keyHint: 'wxyz', subscriptionAvailable: false };
    expect(JSON.parse(text)).toEqual(expected);
    expect(text).not.toContain('AIza-secret');
    const sent = { userId: 'user-a', provider: 'gemini', apiKey: 'AIza-secret-wxyz' };
    expect(rpc.putApiKey).toHaveBeenLastCalledWith(sent);
  });

  it('POST subscription/start returns the authorize url', async () => {
    rpc.startSubscriptionLink.mockResolvedValueOnce({ authorizeUrl: 'https://x/auth' });
    const res = await call('POST', '/anthropic/subscription/start');
    expect(await res.json()).toEqual({ authorizeUrl: 'https://x/auth' });
    expect(rpc.startSubscriptionLink).toHaveBeenLastCalledWith({
      userId: 'user-a',
      provider: 'anthropic',
    });
  });

  it('POST subscription/complete returns the row', async () => {
    rpc.completeSubscriptionLink.mockResolvedValueOnce({ connection: conn });
    rpc.listConnections.mockResolvedValueOnce({ connections: [conn], subscriptionProviders: [] });
    const res = await call('POST', '/openai/subscription/complete', { code: 'c#s' });
    expect(await res.json()).toEqual({ ...row, subscriptionAvailable: false });
    expect(rpc.completeSubscriptionLink).toHaveBeenLastCalledWith({
      userId: 'user-a',
      provider: 'openai',
      code: 'c#s',
    });
  });

  it('DELETE answers 204', async () => {
    rpc.deleteConnection.mockResolvedValueOnce({});
    const res = await call('DELETE', '/openai');
    expect(res.status).toBe(204);
    expect(rpc.deleteConnection).toHaveBeenLastCalledWith({
      userId: 'user-a',
      provider: 'openai',
    });
  });
});

describe('web-search connection', () => {
  const wsConn = { ...conn, provider: 'web-search', keyHint: 'wxyz' };

  it('PUT api-key answers 200 with a key hint', async () => {
    rpc.putApiKey.mockResolvedValueOnce({ connection: wsConn });
    rpc.listConnections.mockResolvedValueOnce({ connections: [wsConn], subscriptionProviders: [] });
    const res = await call('PUT', '/web-search/api-key', { apiKey: 'brave-key-wxyz' });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toEqual({
      ...row,
      provider: 'web-search',
      keyHint: 'wxyz',
      subscriptionAvailable: false,
    });
    expect(PutWebSearchApiKeyResponse.safeParse(json).success).toBe(true);
    expect(rpc.putApiKey).toHaveBeenLastCalledWith({
      userId: 'user-a',
      provider: 'web-search',
      apiKey: 'brave-key-wxyz',
    });
  });

  it('PUT api-key rejects a key one char over the contract max with 400 invalid_body', async () => {
    rpc.putApiKey.mockClear();
    const apiKey = 'x'.repeat(WEB_SEARCH_MAX_KEY_LENGTH + 1);
    const res = await call('PUT', '/web-search/api-key', { ...WEB_SEARCH_PUT_FIXTURE, apiKey });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_body');
    expect(rpc.putApiKey).not.toHaveBeenCalled();
  });

  it('PUT api-key accepts a key exactly at the contract max', async () => {
    rpc.putApiKey.mockResolvedValueOnce({ connection: wsConn });
    rpc.listConnections.mockResolvedValueOnce({ connections: [wsConn], subscriptionProviders: [] });
    const apiKey = 'x'.repeat(WEB_SEARCH_MAX_KEY_LENGTH);
    const res = await call('PUT', '/web-search/api-key', { ...WEB_SEARCH_PUT_FIXTURE, apiKey });
    expect(res.status).toBe(200);
    expect(rpc.putApiKey).toHaveBeenLastCalledWith({
      userId: 'user-a',
      provider: 'web-search',
      apiKey,
    });
  });

  it('subscription start and complete answer 400 without calling the gateway', async () => {
    rpc.startSubscriptionLink.mockClear();
    rpc.completeSubscriptionLink.mockClear();
    expect((await call('POST', '/web-search/subscription/start')).status).toBe(400);
    const done = await call('POST', '/web-search/subscription/complete', { code: 'c#s' });
    expect(done.status).toBe(400);
    expect(rpc.startSubscriptionLink).not.toHaveBeenCalled();
    expect(rpc.completeSubscriptionLink).not.toHaveBeenCalled();
  });

  it('DELETE answers 204 and the list never contains web-search', async () => {
    rpc.deleteConnection.mockResolvedValueOnce({});
    expect((await call('DELETE', '/web-search')).status).toBe(204);
    expect(rpc.deleteConnection).toHaveBeenLastCalledWith({
      userId: 'user-a',
      provider: 'web-search',
    });
    rpc.listConnections.mockResolvedValueOnce({ connections: [wsConn], subscriptionProviders: [] });
    const list = (await (await call('GET', '')).json()) as { providers: { provider: string }[] };
    expect(list.providers.map((p) => p.provider)).toEqual(ORDER);
  });
});

describe('validation', () => {
  it('rejects an unknown provider with 400', async () => {
    const res = await call('PUT', '/nope/api-key', { apiKey: 'k' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_provider');
  });

  it('rejects bad bodies with 400', async () => {
    for (const body of [{}, { apiKey: '' }, { apiKey: 5 }]) {
      const res = await call('PUT', '/openai/api-key', body);
      expect(res.status).toBe(400);
    }
    const res = await call('POST', '/openai/subscription/complete', {});
    expect(res.status).toBe(400);
  });

  it('rejects an oversized body with 413 payload_too_large', async () => {
    const res = await call('PUT', '/openai/api-key', { apiKey: 'k'.repeat(9000) });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      code: 'payload_too_large',
      message: 'request body too large',
    });
  });

  it('requires a bearer token and 404s unsupported methods', async () => {
    const anon = await fetch(`${withClient}/v1/model-providers`);
    expect(anon.status).toBe(401);
    expect((await call('POST', '')).status).toBe(404);
  });
});

describe('error mapping', () => {
  const cases: [Code, string, number, string][] = [
    [Code.InvalidArgument, 'invalid_api_key', 400, 'invalid_api_key'],
    [Code.FailedPrecondition, 'subscription_unavailable', 409, 'subscription_unavailable'],
    [Code.FailedPrecondition, 'link_expired', 409, 'link_expired'],
    [Code.FailedPrecondition, 'provider_not_connected', 409, 'provider_not_connected'],
    [Code.PermissionDenied, 'denied', 502, 'bad_gateway'],
    [Code.Unavailable, 'down', 503, 'unavailable'],
    [Code.Internal, 'boom', 502, 'bad_gateway'],
  ];
  it.each(cases)('maps code %s "%s" to %s', async (code, message, status, expected) => {
    rpc.putApiKey.mockRejectedValueOnce(new ConnectError(message, code));
    const res = await call('PUT', '/openai/api-key', { apiKey: 'k' });
    expect(res.status).toBe(status);
    expect(((await res.json()) as { code: string }).code).toBe(expected);
  });

  it('answers 503 when no client is configured', async () => {
    const res = await call('GET', '', undefined, withoutClient);
    expect(res.status).toBe(503);
  });
});
