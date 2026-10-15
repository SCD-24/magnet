import { createPool } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { insertMessage, stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const USER_A = ulid();
const USER_B = ulid();
const ORIGIN = 'https://app.example';
const hasDb = Boolean(process.env.DATABASE_URL);
const listAgents = vi.fn(() => ({
  agents: [{ id: 'a1', handle: 'h', status: 'active', modelClass: 'triage', instructions: 'x' }],
  nextPageToken: 'next',
}));
const pool = hasDb ? createPool(process.env.DATABASE_URL ?? '') : ({} as pg.Pool);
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
      agents: stubAgents(listAgents),
      pool,
      webOrigin: ORIGIN,
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server.close();
  if (hasDb) await pool.end();
});

describe('routes', () => {
  it('GET /v1/me returns the caller', async () => {
    const res = await get('/v1/me');
    expect(await res.json()).toEqual({ userId: USER_A, username: 'u-a', defaultAgentId: USER_A });
  });

  it('rejects missing or bad bearer with 401', async () => {
    const none = await fetch(`${base}/v1/me`);
    const bad = await fetch(`${base}/v1/agents`, {
      headers: { authorization: 'Bearer evil' },
    }).then((r) => r.status);
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ error: 'unauthorized' });
    expect(bad).toBe(401);
  });

  it('lists agents passing pagination through and capping limit', async () => {
    const res = await get('/v1/agents?pageToken=tok&limit=7');
    expect(await res.json()).toEqual({
      agents: [{ id: 'a1', handle: 'h', status: 'active', modelClass: 'triage' }],
      nextPageToken: 'next',
    });
    expect(listAgents).toHaveBeenLastCalledWith({ userId: USER_A, pageSize: 7, pageToken: 'tok' });
    await get('/v1/agents?limit=9999');
    expect(listAgents).toHaveBeenLastCalledWith({ userId: USER_A, pageSize: 100, pageToken: '' });
  });

  it('validates thread events params', async () => {
    expect((await get('/v1/threads/nope/events')).status).toBe(400);
    expect((await get(`/v1/threads/${ulid()}/events?after=x`)).status).toBe(400);
    expect((await get(`/v1/threads/${ulid()}/events?limit=0`)).status).toBe(400);
  });

  it('answers 404 for unknown paths and CORS preflight', async () => {
    expect((await get('/v1/nope')).status).toBe(404);
    const pre = await fetch(`${base}/v1/me`, { method: 'OPTIONS', headers: { origin: ORIGIN } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(pre.headers.get('access-control-allow-methods')).toContain('PUT');
    expect(pre.headers.get('access-control-allow-methods')).toContain('DELETE');
  });
});

describe.skipIf(!hasDb)('thread events (requires DATABASE_URL)', () => {
  it('returns only the caller own events and paginates', async () => {
    const threadId = ulid();
    const first = await insertMessage(pool, USER_A, threadId);
    const second = await insertMessage(pool, USER_A, threadId);
    await insertMessage(pool, USER_B, threadId);
    const body = (await (await get(`/v1/threads/${threadId}/events`)).json()) as {
      events: { id: string }[];
      nextAfter: string | null;
    };
    expect(body.events.map((e) => e.id)).toEqual([first, second]);
    expect(body.nextAfter).toBeNull();
    const page = (await (await get(`/v1/threads/${threadId}/events?limit=1`)).json()) as {
      nextAfter: string | null;
    };
    expect(page.nextAfter).toBe(first);
  });
});
