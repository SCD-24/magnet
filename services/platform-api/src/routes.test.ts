import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { Agents, Computer, ProviderConnections } from '@magnet/guard-proto';
import { AuthError, createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const getAgent = vi.fn();
const deleteOwnComputer = vi.fn(() => Promise.resolve({ vmId: 'v', deleted: true }));

const USER_A = ulid();
const USER_B = ulid();
const ORIGIN = 'https://app.example';
const listAgents = vi.fn(() => ({
  agents: [
    {
      id: 'a1',
      handle: 'h',
      status: 'active',
      name: 'T',
      description: 'D',
      modelClass: 'triage',
      instructions: 'x',
      definitionVersion: '3',
      modelProvider: 'anthropic',
      modelId: 'm1',
    },
  ],
  nextPageToken: 'next',
}));
const pool = {} as pg.Pool;
let server: HttpServer;
let base: string;

const get = (path: string, user = 'a'): Promise<Response> =>
  fetch(`${base}${path}`, { headers: { authorization: `Bearer good-${user}` } });

beforeAll(async () => {
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
      agents: { ...stubAgents(listAgents), getAgent } as unknown as Client<typeof Agents>,
      pool,
      webOrigin: ORIGIN,
      computer: { deleteOwnComputer } as unknown as Client<typeof Computer>,
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server.close();
});

describe('routes', () => {
  it('GET /v1/me returns the caller', async () => {
    const res = await get('/v1/me');
    expect(await res.json()).toEqual({
      userId: USER_A,
      username: 'u-a',
      defaultAgentId: USER_A,
      modelProvidersReady: null,
      agentBootstrap: 'unavailable',
      isAdmin: false,
    });
  });

  it('POST /v1/agents:bootstrap answers 503 without the registry admin client', async () => {
    const res = await fetch(`${base}/v1/agents:bootstrap`, {
      method: 'POST',
      headers: { authorization: 'Bearer good-a' },
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe('agent_admin_unavailable');
    const anon = await fetch(`${base}/v1/agents:bootstrap`, { method: 'POST' });
    expect(anon.status).toBe(401);
  });

  it('GET /v1/me reports modelProvidersReady true/false/null', async () => {
    const listConnections = vi.fn();
    const srv = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: USER_A }, ''),
        agents: stubAgents(listAgents),
        pool,
        webOrigin: ORIGIN,
        providerConnections: { listConnections } as unknown as Client<typeof ProviderConnections>,
      }),
    });
    const ready = async (): Promise<unknown> => {
      const res = await fetch(`http://127.0.0.1:${srv.port}/v1/me`, {
        headers: { authorization: 'Bearer good-a' },
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { modelProvidersReady: unknown }).modelProvidersReady;
    };
    try {
      const ws = { provider: 'web-search', status: 'active' };
      const an = { provider: 'anthropic', status: 'active' };
      listConnections.mockResolvedValueOnce({ connections: [ws] });
      expect(await ready()).toBe(false);
      listConnections.mockResolvedValueOnce({ connections: [ws, an] });
      expect(await ready()).toBe(true);
      listConnections.mockResolvedValueOnce({ connections: [{ ...an, status: 'x' }] });
      expect(await ready()).toBe(false);
      listConnections.mockResolvedValueOnce({ connections: [] });
      expect(await ready()).toBe(false);
      listConnections.mockRejectedValueOnce(new ConnectError('x', Code.Unavailable));
      expect(await ready()).toBeNull();
    } finally {
      await srv.close();
    }
  });

  it('GET /v1/me answers modelProvidersReady null when ListConnections hangs', async () => {
    const listConnections = vi.fn(() => new Promise<never>(() => undefined));
    const srv = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: USER_A }, ''),
        agents: stubAgents(listAgents),
        pool,
        webOrigin: ORIGIN,
        providersTimeoutMs: 20,
        providerConnections: { listConnections } as unknown as Client<typeof ProviderConnections>,
      }),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/v1/me`, {
        headers: { authorization: 'Bearer good-a' },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { modelProvidersReady: unknown };
      expect(body.modelProvidersReady).toBeNull();
    } finally {
      await srv.close();
    }
  });

  it('GET /v1/me returns null defaultAgentId when empty', async () => {
    const srv = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: USER_A }, ''),
        agents: stubAgents(listAgents),
        pool,
        webOrigin: ORIGIN,
      }),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/v1/me`, {
        headers: { authorization: 'Bearer good-a' },
      });
      expect(await res.json()).toEqual({
        userId: USER_A,
        username: 'u-a',
        defaultAgentId: null,
        modelProvidersReady: null,
        agentBootstrap: 'unavailable',
        isAdmin: false,
      });
    } finally {
      await srv.close();
    }
  });

  it('answers 404 for GET agent model and PUT agent without /model', async () => {
    expect((await get(`/v1/agents/${ulid()}/model`)).status).toBe(404);
    const put = await fetch(`${base}/v1/agents/${ulid()}`, {
      method: 'PUT',
      headers: { authorization: 'Bearer good-a' },
    });
    expect(put.status).toBe(404);
  });

  it('rejects missing or bad bearer with 401', async () => {
    const none = await fetch(`${base}/v1/me`);
    const bad = await fetch(`${base}/v1/agents`, {
      headers: { authorization: 'Bearer evil' },
    }).then((r) => r.status);
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({
      code: 'unauthorized',
      message: 'authentication required',
    });
    expect(bad).toBe(401);
  });

  it.each([
    ['discovery', 503, 'auth_unavailable', '5'],
    ['expired', 401, 'unauthorized', null],
  ] as const)('answers a %s token with %s %s', async (reason, status, code, retryAfter) => {
    vi.spyOn(stubVerifier, 'verify').mockRejectedValueOnce(new AuthError(reason, 'rejected'));
    const r = await get('/v1/agents');
    const body = (await r.json()) as { code: string };
    expect([r.status, r.headers.get('retry-after'), body.code]).toEqual([status, retryAfter, code]);
  });

  it('lists agents passing pagination through and capping limit', async () => {
    const res = await get('/v1/agents?pageToken=tok&limit=7');
    expect(await res.json()).toEqual({
      agents: [
        {
          id: 'a1',
          handle: 'h',
          status: 'active',
          title: 'T',
          description: 'D',
          instructions: 'x',
          modelClass: 'triage',
          version: 3,
          model_provider: 'anthropic',
          model_id: 'm1',
        },
      ],
      nextPageToken: 'next',
    });
    expect(listAgents).toHaveBeenLastCalledWith({
      userId: USER_A,
      pageSize: 7,
      pageToken: 'tok',
      includeArchived: false,
    });
    await get('/v1/agents?limit=9999');
    expect(listAgents).toHaveBeenLastCalledWith({
      userId: USER_A,
      pageSize: 100,
      pageToken: '',
      includeArchived: false,
    });
  });

  it('passes include_archived=true to the registry and rejects other values', async () => {
    await get('/v1/agents?include_archived=true');
    expect(listAgents).toHaveBeenLastCalledWith({
      userId: USER_A,
      pageSize: 50,
      pageToken: '',
      includeArchived: true,
    });
    const bad = await get('/v1/agents?include_archived=yes');
    expect([bad.status, await bad.json()]).toEqual([
      400,
      { code: 'invalid_query', message: 'include_archived must be true or false' },
    ]);
  });

  it('answers invalid_limit with code and message', async () => {
    const res = await get('/v1/agents?limit=0');
    expect([res.status, await res.json()]).toEqual([
      400,
      { code: 'invalid_limit', message: 'limit must be a positive integer' },
    ]);
  });

  it('GET /v1/agents/:id returns one agent', async () => {
    const id = ulid();
    getAgent.mockResolvedValueOnce({
      id,
      handle: 'h',
      status: 'active',
      name: 'T',
      description: '',
      instructions: 'x',
      modelClass: 'triage',
      definitionVersion: '',
      modelProvider: '',
      modelId: '',
    });
    const res = await get(`/v1/agents/${id}`);
    expect([res.status, await res.json()]).toEqual([
      200,
      {
        id,
        handle: 'h',
        status: 'active',
        title: 'T',
        description: '',
        instructions: 'x',
        modelClass: 'triage',
        version: null,
        model_provider: null,
        model_id: null,
        effective_model: null,
      },
    ]);
    expect(getAgent).toHaveBeenLastCalledWith({
      userId: USER_A,
      agentId: id,
      includeArchived: true,
    });
  });

  it('GET /v1/agents/:id validates and maps errors', async () => {
    const bad = await get('/v1/agents/nope');
    expect([bad.status, await bad.json()]).toEqual([
      400,
      { code: 'invalid_id', message: 'invalid agent id' },
    ]);
    getAgent.mockRejectedValueOnce(new ConnectError('x', Code.NotFound));
    const missing = await get(`/v1/agents/${ulid()}`);
    expect([missing.status, await missing.json()]).toEqual([
      404,
      { code: 'not_found', message: 'agent not found' },
    ]);
    getAgent.mockRejectedValueOnce(new ConnectError('x', Code.Unavailable));
    const down = await get(`/v1/agents/${ulid()}`);
    expect(down.headers.get('retry-after')).toBe('5');
    expect([down.status, await down.json()]).toEqual([
      503,
      { code: 'registry_unavailable', message: 'registry unavailable' },
    ]);
    getAgent.mockRejectedValueOnce(new ConnectError('x', Code.Internal));
    const broken = await get(`/v1/agents/${ulid()}`);
    expect(broken.headers.get('retry-after')).toBeNull();
    expect([broken.status, await broken.json()]).toEqual([
      502,
      { code: 'registry_unavailable', message: 'registry unavailable' },
    ]);
  });

  it('answers unauthenticated agent routes with code and message', async () => {
    const expected = [401, { code: 'unauthorized', message: 'authentication required' }];
    for (const path of ['/v1/agents', `/v1/agents/${ulid()}`]) {
      const res = await fetch(`${base}${path}`);
      expect([res.status, await res.json()]).toEqual(expected);
    }
    const prefs = await fetch(`${base}/v1/agents/${ulid()}/notification-prefs`);
    expect([prefs.status, await prefs.json()]).toEqual(expected);
  });

  it('answers unknown paths with 404 not_found', async () => {
    const res = await get('/v1/nope');
    expect([res.status, await res.json()]).toEqual([
      404,
      { code: 'not_found', message: 'not found' },
    ]);
  });

  it('validates thread events params', async () => {
    expect((await get('/v1/threads/nope/events')).status).toBe(400);
    expect((await get(`/v1/threads/${ulid()}/events?after=x`)).status).toBe(400);
    expect((await get(`/v1/threads/${ulid()}/events?limit=0`)).status).toBe(400);
    expect((await get(`/v1/threads/${ulid()}/events?before=x`)).status).toBe(400);
  });

  it('validates agent thread list params', async () => {
    expect((await get('/v1/agents/nope/threads')).status).toBe(400);
    expect((await get(`/v1/agents/${ulid()}/threads?limit=0`)).status).toBe(400);
    expect((await get(`/v1/agents/${ulid()}/threads?limit=x`)).status).toBe(400);
    const bad = await get('/v1/agents/nope/threads');
    expect(((await bad.json()) as { code: string }).code).toBe('invalid_id');
    const anon = await fetch(`${base}/v1/agents/${ulid()}/threads`);
    expect(anon.status).toBe(401);
    const post = await fetch(`${base}/v1/agents/${ulid()}/threads`, {
      method: 'POST',
      headers: { authorization: 'Bearer good-a' },
    });
    expect(post.status).toBe(404);
  });

  it('answers 404 for unknown paths and CORS preflight', async () => {
    expect((await get('/v1/nope')).status).toBe(404);
    const pre = await fetch(`${base}/v1/me`, { method: 'OPTIONS', headers: { origin: ORIGIN } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(pre.headers.get('access-control-allow-methods')).toContain('PUT');
    expect(pre.headers.get('access-control-allow-methods')).toContain('DELETE');
  });

  it('DELETE /v1/agents/:id/computer/own is registered behind auth', async () => {
    const url = `${base}/v1/agents/${ulid()}/computer/own`;
    expect((await fetch(url, { method: 'DELETE' })).status).toBe(401);
    const res = await fetch(url, { method: 'DELETE', headers: { authorization: 'Bearer good-a' } });
    expect(res.status).toBe(204);
    expect(deleteOwnComputer).toHaveBeenCalledTimes(1);
  });
});
