import type { Client } from '@connectrpc/connect';
import { ModelRouting } from '@magnet/api-contract';
import type { ModelGateway } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isModelRoutingRoute } from './model-routing.js';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const USER_A = ulid();
const USER_B = ulid();

interface Row {
  tiers: string;
  decider_source: string | null;
  decider_provider: string | null;
  decider_model: string | null;
  allow_stronger: boolean;
  version: number;
}

/** In-memory stand-in for runtime.user_model_routing, answering the statements the store runs. */
const rows = new Map<string, Row>();
let userId = '';
const fakeClient = {
  query: (sql: string, p: unknown[] = []): Promise<{ rows: unknown[] }> => {
    if (sql.startsWith('SELECT set_config')) userId = String(p[0]);
    const existing = rows.get(userId);
    if (sql.startsWith('SELECT tiers')) {
      if (existing === undefined) return Promise.resolve({ rows: [] });
      return Promise.resolve({ rows: [{ ...existing, tiers: JSON.parse(existing.tiers) }] });
    }
    const next = { tiers: p[0] as string, decider_source: p[1], decider_provider: p[2] } as Row;
    Object.assign(next, { decider_model: p[3], allow_stronger: p[4] });
    if (sql.startsWith('INSERT') && existing === undefined) {
      rows.set(userId, { ...next, version: 1 });
      return Promise.resolve({ rows: [{ version: 1 }] });
    }
    if (sql.startsWith('UPDATE') && existing !== undefined && existing.version === p[5]) {
      rows.set(userId, { ...next, version: existing.version + 1 });
      return Promise.resolve({ rows: [{ version: existing.version + 1 }] });
    }
    return Promise.resolve({ rows: [] });
  },
  release: (): void => undefined,
};
const pool = { connect: () => Promise.resolve(fakeClient) } as unknown as pg.Pool;

const gateway = { listModels: vi.fn(), listDecisionModels: vi.fn() };
const offered = [
  { provider: 'anthropic', model: 'haiku' },
  { provider: 'anthropic', model: 'opus' },
];
const choices = {
  fast: { provider: 'anthropic', model: 'haiku' },
  balanced: { provider: 'anthropic', model: 'opus' },
  deep: { provider: 'anthropic', model: 'opus' },
};
const put = (over: Record<string, unknown> = {}) => ({
  tiers: choices,
  decider: { source: 'typesafe', provider: 'typesafe', model: 'router' },
  allow_stronger: true,
  expected_version: 0,
  ...over,
});

let server: HttpServer;
let base: string;
const call = (method: string, body?: unknown, user = 'a', url = base): Promise<Response> =>
  fetch(`${url}/v1/me/model-routing`, {
    method,
    headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function serve(withModels: boolean): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
      agents: stubAgents(() => ({})),
      pool,
      webOrigin: 'https://app.example',
      ...(withModels ? { models: gateway as unknown as Client<typeof ModelGateway> } : {}),
    }),
  });
}

beforeAll(async () => {
  server = await serve(true);
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => {
  rows.clear();
  gateway.listModels.mockResolvedValue({ models: offered });
  gateway.listDecisionModels.mockResolvedValue({
    models: [{ source: 'typesafe', provider: 'typesafe', model: 'router' }],
  });
});

describe('PUT /v1/me/model-routing with Gemini and another provider', () => {
  const mixed = [
    { provider: 'gemini', model: 'gemini-4-hydrogen' },
    { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
    { provider: 'anthropic', model: 'opus' },
  ];

  it('accepts a Gemini tier mixed with an Anthropic tier and a Gemini chat decider', async () => {
    gateway.listModels.mockResolvedValue({ models: mixed });
    gateway.listDecisionModels.mockResolvedValue({
      models: [{ source: 'chat', provider: 'gemini', model: 'gemini-3.5-flash-lite' }],
    });
    const body = put({
      tiers: {
        fast: { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
        balanced: { provider: 'gemini', model: 'gemini-4-hydrogen' },
        deep: { provider: 'anthropic', model: 'opus' },
      },
      decider: { source: 'chat', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
    });
    const res = await call('PUT', body);
    expect(res.status).toBe(HTTP_OK);
    const saved = ModelRouting.parse(await res.json());
    expect(saved.tiers.fast).toMatchObject({ provider: 'gemini', status: 'ok' });
    expect(saved.tiers.deep).toMatchObject({ provider: 'anthropic', status: 'ok' });
    expect(saved.decider).toMatchObject({ source: 'chat', provider: 'gemini', status: 'ok' });
  });

  it('rejects a Gemini tier when Gemini is not connected', async () => {
    const res = await call(
      'PUT',
      put({ tiers: { fast: { provider: 'gemini', model: 'gemini-4-hydrogen' } } }),
    );
    expect(res.status).toBe(HTTP_BAD_REQUEST);
  });
});

describe('GET /v1/me/model-routing', () => {
  it('reports defaults at version 0 when nothing is stored', async () => {
    const res = await call('GET');
    expect(res.status).toBe(HTTP_OK);
    expect(ModelRouting.parse(await res.json())).toEqual({
      tiers: {},
      decider: null,
      allow_stronger: false,
      version: 0,
    });
  });

  it('computes each tier status against the caller current models', async () => {
    expect((await call('PUT', put())).status).toBe(HTTP_OK);
    gateway.listModels.mockResolvedValue({ models: [{ provider: 'anthropic', model: 'haiku' }] });
    const body = ModelRouting.parse(await (await call('GET')).json());
    expect(body.tiers.fast?.status).toBe('ok');
    expect(body.tiers.balanced?.status).toBe('model_unavailable');
    gateway.listModels.mockResolvedValue({ models: [{ provider: 'openai', model: 'x' }] });
    const gone = ModelRouting.parse(await (await call('GET')).json());
    expect(gone.tiers.fast?.status).toBe('provider_disconnected');
    expect(gone.version).toBe(1);
  });

  it('computes the decider status: ok, model_unavailable, provider_disconnected', async () => {
    await call('PUT', put());
    const decider = { source: 'typesafe', provider: 'typesafe', model: 'router' };
    const get = async (): Promise<ModelRouting> =>
      ModelRouting.parse(await (await call('GET')).json());
    expect((await get()).decider).toEqual({ ...decider, status: 'ok' });
    gateway.listDecisionModels.mockResolvedValue({
      models: [{ source: 'typesafe', provider: 'typesafe', model: 'other' }],
    });
    expect((await get()).decider?.status).toBe('model_unavailable');
    gateway.listDecisionModels.mockResolvedValue({ models: [] });
    expect((await get()).decider?.status).toBe('provider_disconnected');
  });

  it('answers 503 when the gateway is not configured', async () => {
    const bare = await serve(false);
    try {
      const res = await call('GET', undefined, 'a', `http://127.0.0.1:${bare.port}`);
      expect(res.status).toBe(HTTP_UNAVAILABLE);
    } finally {
      await bare.close();
    }
  });
});

describe('PUT /v1/me/model-routing', () => {
  it('saves the first version as 1, then increments, and returns the new routing', async () => {
    const first = ModelRouting.parse(await (await call('PUT', put())).json());
    expect(first).toMatchObject({ version: 1, allow_stronger: true });
    expect(first.tiers.fast).toEqual({ ...choices.fast, status: 'ok' });
    const second = await call('PUT', put({ expected_version: 1, decider: null }));
    expect(ModelRouting.parse(await second.json())).toMatchObject({ version: 2, decider: null });
  });

  it('rejects a stale expected_version with 409 and keeps the stored row', async () => {
    await call('PUT', put());
    expect((await call('PUT', put({ expected_version: 0 }))).status).toBe(HTTP_CONFLICT);
    expect((await call('PUT', put({ expected_version: 5 }))).status).toBe(HTTP_CONFLICT);
    expect(rows.get(USER_A)?.version).toBe(1);
  });

  it('rejects a tier pair not on the caller list with 400 and stores nothing', async () => {
    const tiers = { ...choices, deep: { provider: 'anthropic', model: 'unknown' } };
    expect((await call('PUT', put({ tiers }))).status).toBe(HTTP_BAD_REQUEST);
    expect(rows.size).toBe(0);
  });

  it('rejects a decider not on the caller list with 400', async () => {
    const decider = { source: 'openrouter', provider: 'x', model: 'y' };
    expect((await call('PUT', put({ decider }))).status).toBe(HTTP_BAD_REQUEST);
    expect(rows.size).toBe(0);
  });

  it.each([
    ['unknown key', { extra: 1 }],
    ['missing expected_version', { expected_version: undefined }],
    ['decider status', { decider: { source: 'typesafe', status: 'ok' } }],
  ])('rejects %s with 400', async (_name, over) => {
    expect((await call('PUT', put(over))).status).toBe(HTTP_BAD_REQUEST);
  });

  it('accepts a partial tiers map; a missing tier stays unset', async () => {
    const res = await call('PUT', put({ tiers: { fast: choices.fast } }));
    const body = ModelRouting.parse(await res.json());
    expect(Object.keys(body.tiers)).toEqual(['fast']);
  });

  it('keeps each user row separate', async () => {
    await call('PUT', put());
    expect(ModelRouting.parse(await (await call('GET', undefined, 'b')).json()).version).toBe(0);
  });
});

describe('isModelRoutingRoute', () => {
  it.each([
    ['GET', '/v1/me/model-routing', true],
    ['PUT', '/v1/me/model-routing', true],
    ['DELETE', '/v1/me/model-routing', false],
    ['GET', '/v1/me/model-routing/x', false],
  ])('%s %s -> %s', (method, path, expected) => {
    expect(isModelRoutingRoute(method, path)).toBe(expected);
  });
});
