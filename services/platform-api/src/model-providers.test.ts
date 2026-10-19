import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { ProviderConnections } from '@magnet/guard-proto';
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

async function serve(providerConnections?: Client<typeof ProviderConnections>): Promise<string> {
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
    }),
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

const headers = { authorization: 'Bearer good-a', 'content-type': 'application/json' };
const conn = {
  provider: 'openai',
  authKind: 'api_key',
  keyHint: 'abcd',
  connectedAt: '2025-01-01T00:00:00Z',
  status: 'active',
};
const row = {
  provider: 'openai',
  connected: true,
  authKind: 'api_key',
  keyHint: 'abcd',
  status: 'active',
  connectedAt: '2025-01-01T00:00:00Z',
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
});

afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

describe('GET /v1/model-providers', () => {
  it('lists all three providers in order with availability', async () => {
    rpc.listConnections.mockResolvedValueOnce({
      connections: [conn],
      subscriptionProviders: ['anthropic', 'openrouter'],
    });
    const res = await call('GET', '');
    expect(res.status).toBe(200);
    const empty = { authKind: null, keyHint: null, status: null, connectedAt: null };
    expect(await res.json()).toEqual({
      providers: [
        { provider: 'anthropic', connected: false, ...empty, subscriptionAvailable: true },
        { ...row, subscriptionAvailable: false },
        { provider: 'openrouter', connected: false, ...empty, subscriptionAvailable: false },
      ],
    });
    expect(rpc.listConnections).toHaveBeenLastCalledWith({ userId: 'user-a' });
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
    expect(await res.json()).toEqual({
      ...row,
      provider: 'web-search',
      keyHint: 'wxyz',
      subscriptionAvailable: false,
    });
    expect(rpc.putApiKey).toHaveBeenLastCalledWith({
      userId: 'user-a',
      provider: 'web-search',
      apiKey: 'brave-key-wxyz',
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
    expect(list.providers.map((p) => p.provider)).toEqual(['anthropic', 'openai', 'openrouter']);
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
