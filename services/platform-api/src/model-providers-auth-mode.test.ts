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
  setAuthMode: vi.fn(),
  putApiKey: vi.fn(),
  completeSubscriptionLink: vi.fn(),
};
let server: HttpServer;
let base: string;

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

const call = (path: string, body?: unknown, method = 'PUT') =>
  fetch(`${base}/v1/model-providers${path}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  server = await startHttpServer({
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
      providerConnections: rpc as unknown as Client<typeof ProviderConnections>,
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server.close();
});

describe('write responses come from the fresh list', () => {
  // The real gateway returns the written connection without the three derived fields.
  const written = {
    ...conn,
    provider: 'anthropic',
    hasApiKey: false,
    hasSubscription: false,
    authMode: '',
  };
  const listed = { ...conn, provider: 'anthropic' };
  const listedSub = {
    ...listed,
    authKind: 'subscription',
    status: 'needs_reauth',
    hasSubscription: true,
    authMode: 'subscription',
  };
  const list = (c: unknown[]) => ({ connections: c, subscriptionProviders: ['anthropic'] });

  it('PUT api-key reports hasApiKey and authMode from the list', async () => {
    rpc.putApiKey.mockResolvedValueOnce({ connection: written });
    rpc.listConnections.mockResolvedValueOnce(list([listed]));
    const res = await call('/anthropic/api-key', { apiKey: 'sk-secret' });
    expect(await res.json()).toEqual({
      ...row,
      provider: 'anthropic',
      subscriptionAvailable: true,
    });
  });

  it('PUT api-key in subscription mode returns the listed subscription row', async () => {
    rpc.putApiKey.mockResolvedValueOnce({ connection: written });
    rpc.listConnections.mockResolvedValueOnce(list([listedSub]));
    const res = await call('/anthropic/api-key', { apiKey: 'sk-secret' });
    expect(await res.json()).toEqual({
      ...row,
      ...listedSub,
      connected: true,
      subscriptionAvailable: true,
    });
  });

  it('complete-link returns the listed row', async () => {
    rpc.completeSubscriptionLink.mockResolvedValueOnce({ connection: written });
    rpc.listConnections.mockResolvedValueOnce(list([listedSub]));
    const res = await call('/anthropic/subscription/complete', { code: 'c#s' }, 'POST');
    expect(await res.json()).toEqual({
      ...row,
      ...listedSub,
      connected: true,
      subscriptionAvailable: true,
    });
  });

  it('complete-link returns the not-connected row when the list has none', async () => {
    rpc.completeSubscriptionLink.mockResolvedValueOnce({ connection: written });
    rpc.listConnections.mockResolvedValueOnce(list([]));
    const res = await call('/anthropic/subscription/complete', { code: 'c#s' }, 'POST');
    expect(await res.json()).toMatchObject({
      provider: 'anthropic',
      connected: false,
      authKind: null,
      hasApiKey: false,
      authMode: null,
    });
  });

  it('reports an empty authMode as null', async () => {
    rpc.setAuthMode.mockResolvedValueOnce({});
    rpc.listConnections.mockResolvedValueOnce(list([{ ...listed, authMode: '' }]));
    const res = await call('/anthropic/auth-mode', { authMode: 'api_key' });
    expect(await res.json()).toMatchObject({ connected: true, authMode: null });
  });
});

describe('PUT auth-mode', () => {
  const sub = {
    ...conn,
    authKind: 'subscription',
    hasSubscription: true,
    authMode: 'subscription',
  };

  it('calls SetAuthMode for the session user and returns the updated row', async () => {
    rpc.setAuthMode.mockResolvedValueOnce({});
    rpc.listConnections.mockResolvedValueOnce({
      connections: [sub],
      subscriptionProviders: ['openai'],
    });
    const res = await call('/openai/auth-mode', { authMode: 'subscription' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ...row,
      authKind: 'subscription',
      hasSubscription: true,
      authMode: 'subscription',
      subscriptionAvailable: true,
    });
    expect(rpc.setAuthMode).toHaveBeenLastCalledWith({
      userId: 'user-a',
      provider: 'openai',
      authMode: 'subscription',
    });
  });

  it('rejects a body userId, an unknown mode and an unknown provider with 400', async () => {
    rpc.setAuthMode.mockClear();
    const bodies = [{ authMode: 'api_key', userId: 'evil' }, { authMode: 'oauth' }, {}];
    for (const body of bodies) {
      const res = await call('/openai/auth-mode', body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('invalid_body');
    }
    const res = await call('/nope/auth-mode', { authMode: 'api_key' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_provider');
    expect(rpc.setAuthMode).not.toHaveBeenCalled();
  });

  it('maps gateway FailedPrecondition to 409', async () => {
    rpc.setAuthMode.mockRejectedValueOnce(
      new ConnectError('subscription_unavailable', Code.FailedPrecondition),
    );
    const res = await call('/anthropic/auth-mode', { authMode: 'subscription' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('subscription_unavailable');
  });

  it('refuses an unauthenticated call with 401', async () => {
    rpc.setAuthMode.mockClear();
    const res = await fetch(`${base}/v1/model-providers/openai/auth-mode`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ authMode: 'api_key' }),
    });
    expect(res.status).toBe(401);
    expect(rpc.setAuthMode).not.toHaveBeenCalled();
  });
});

describe('GET /v1/me modelProvidersReady', () => {
  it('counts a needs_reauth row that still has an API key as ready', async () => {
    const stale = { ...conn, provider: 'anthropic', status: 'needs_reauth', hasApiKey: true };
    rpc.listConnections.mockResolvedValueOnce({ connections: [stale] });
    const res = await fetch(`${base}/v1/me`, { headers });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { modelProvidersReady: unknown }).modelProvidersReady).toBe(true);
  });
});
