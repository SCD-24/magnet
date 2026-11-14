import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { DecisionModels, DecisionProviders } from '@magnet/api-contract';
import type { ModelGateway, ProviderConnections } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const conns = {
  listConnections: vi.fn(),
  putApiKey: vi.fn(),
  deleteConnection: vi.fn(),
};
const gateway = { listDecisionModels: vi.fn() };
const servers: HttpServer[] = [];
let base: string;
let bare: string;

async function serve(withClients: boolean): Promise<string> {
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
      ...(withClients
        ? {
            providerConnections: conns as unknown as Client<typeof ProviderConnections>,
            models: gateway as unknown as Client<typeof ModelGateway>,
          }
        : {}),
    }),
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

const headers = { authorization: 'Bearer good-a', 'content-type': 'application/json' };
const call = (method: string, path: string, body?: unknown, url = base) =>
  fetch(`${url}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const connection = (provider: string) => ({
  provider,
  authKind: 'api_key',
  keyHint: 'wxyz',
  connectedAt: '2025-01-01T00:00:00Z',
  status: 'active',
  hasApiKey: true,
  hasSubscription: false,
  authMode: 'api_key',
});

beforeAll(async () => {
  base = await serve(true);
  bare = await serve(false);
});

afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

describe('GET /v1/decision-providers', () => {
  it('lists typesafe and openrouter with connected flags and no key material', async () => {
    conns.listConnections.mockResolvedValueOnce({
      connections: [connection('openrouter')],
      subscriptionProviders: [],
    });
    const res = await call('GET', '/v1/decision-providers');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(DecisionProviders.parse(body)).toEqual({
      providers: [
        { source: 'typesafe', connected: false },
        { source: 'openrouter', connected: true },
      ],
    });
    expect(JSON.stringify(body)).not.toContain('wxyz');
    expect(conns.listConnections).toHaveBeenLastCalledWith({ userId: 'user-a' });
  });

  it('reports typesafe connected when its key is stored', async () => {
    conns.listConnections.mockResolvedValueOnce({
      connections: [connection('typesafe')],
      subscriptionProviders: [],
    });
    const body = DecisionProviders.parse(
      await (await call('GET', '/v1/decision-providers')).json(),
    );
    expect(body.providers[0]).toEqual({ source: 'typesafe', connected: true });
  });

  it('answers 401 without a bearer token', async () => {
    const res = await fetch(`${base}/v1/decision-providers`);
    expect(res.status).toBe(401);
  });

  it('answers 503 when the gateway is not configured', async () => {
    expect((await call('GET', '/v1/decision-providers', undefined, bare)).status).toBe(503);
  });
});

describe('PUT /v1/decision-providers/typesafe/api-key', () => {
  const path = '/v1/decision-providers/typesafe/api-key';

  it('stores the key for the caller and answers connected', async () => {
    conns.putApiKey.mockResolvedValueOnce({ connection: connection('typesafe') });
    const res = await call('PUT', path, { apiKey: 'sk-secret', userId: 'evil' });
    expect(res.status).toBe(200);
    expect(DecisionProviders.shape.providers.element.parse(await res.json())).toEqual({
      source: 'typesafe',
      connected: true,
    });
    expect(conns.putApiKey).toHaveBeenLastCalledWith({
      userId: 'user-a',
      provider: 'typesafe',
      apiKey: 'sk-secret',
    });
  });

  it('answers 400 invalid_api_key for a key the gateway rejects', async () => {
    conns.putApiKey.mockRejectedValueOnce(
      new ConnectError('invalid_api_key', Code.InvalidArgument),
    );
    const res = await call('PUT', path, { apiKey: 'bad' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_api_key');
  });

  it('answers 400 invalid_body for a missing or empty key', async () => {
    const res = await call('PUT', path, { apiKey: '' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_body');
  });

  it('answers 401 without a bearer token', async () => {
    const res = await fetch(`${base}${path}`, { method: 'PUT', body: '{}' });
    expect(res.status).toBe(401);
  });
});

describe('DELETE /v1/decision-providers/typesafe/api-key', () => {
  it('removes the typesafe connection and answers 204', async () => {
    conns.deleteConnection.mockResolvedValueOnce({});
    const res = await call('DELETE', '/v1/decision-providers/typesafe/api-key');
    expect(res.status).toBe(204);
    expect(conns.deleteConnection).toHaveBeenLastCalledWith({
      userId: 'user-a',
      provider: 'typesafe',
    });
  });

  it('answers 401 without a bearer token', async () => {
    const res = await fetch(`${base}/v1/decision-providers/typesafe/api-key`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(401);
  });
});

describe('GET /v1/decision-models', () => {
  it('returns only what the gateway offers, in contract shape', async () => {
    gateway.listDecisionModels.mockResolvedValueOnce({
      models: [
        { source: 'typesafe', provider: 'typesafe', model: 'jev-1', displayName: 'Jev 1' },
        {
          source: 'openrouter',
          provider: 'openrouter',
          model: '~typesafe/jev-latest',
          displayName: 'Jev',
          pricing: { inputPerMillion: 1, outputPerMillion: 2 },
        },
      ],
    });
    const res = await call('GET', '/v1/decision-models');
    expect(res.status).toBe(200);
    expect(DecisionModels.parse(await res.json())).toEqual({
      models: [
        { source: 'typesafe', provider: 'typesafe', model: 'jev-1', display_name: 'Jev 1' },
        {
          source: 'openrouter',
          provider: 'openrouter',
          model: '~typesafe/jev-latest',
          display_name: 'Jev',
          pricing: { input_per_million: 1, output_per_million: 2 },
        },
      ],
    });
    expect(gateway.listDecisionModels).toHaveBeenLastCalledWith({ userId: 'user-a' });
  });

  it('answers 401 without a bearer token', async () => {
    expect((await fetch(`${base}/v1/decision-models`)).status).toBe(401);
  });

  it('maps an unavailable gateway to 503', async () => {
    gateway.listDecisionModels.mockRejectedValueOnce(new ConnectError('down', Code.Unavailable));
    expect((await call('GET', '/v1/decision-models')).status).toBe(503);
  });
});
