import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const USER_A = ulid();
const THREAD = ulid();
const WAIT_SECONDS = 120;

/** Stand-in for the database: records inserted parameters; `wait` answers the limit query. */
const inserted: unknown[][] = [];
let wait: number | undefined;
const fakeClient = {
  query: (sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> => {
    if (sql.startsWith('SELECT ceil')) {
      return Promise.resolve({ rows: wait === undefined ? [] : [{ wait }] });
    }
    if (sql.startsWith('INSERT')) inserted.push(params);
    return Promise.resolve({ rows: [] });
  },
  release: (): void => undefined,
};
const pool = { connect: () => Promise.resolve(fakeClient) } as unknown as pg.Pool;

let server: HttpServer;
const post = (body: unknown): Promise<Response> =>
  fetch(`http://127.0.0.1:${server.port}/v1/feedback`, {
    method: 'POST',
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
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
      userDirectory: stubDirectory({ a: USER_A }, USER_A),
      agents: stubAgents(() => ({})),
      pool,
      webOrigin: 'https://app.example',
    }),
  });
});
afterAll(() => server.close());
beforeEach(() => {
  inserted.length = 0;
  wait = undefined;
});

describe('POST /v1/feedback', () => {
  it('stores the report without the path’s query and fragment and answers 201', async () => {
    const client = { userAgent: 'UA', path: '/chat?token=secret#frag', appVersion: '1' };
    const res = await post({ kind: 'bug', text: ' broken ', threadId: THREAD, client });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const stored = JSON.stringify({ ...client, path: '/chat' });
    expect(inserted).toEqual([[id, USER_A, 'bug', 'broken', THREAD, null, stored]]);
  });

  it.each(['/a#token=secret', '/a?x=1\ny=secret'])('cuts the path %j to /a', async (path) => {
    await post({ kind: 'idea', text: 't', client: { path } });
    expect(inserted[0]?.[6]).toBe('{"path":"/a"}');
  });

  it.each([
    ['unknown kind', { kind: 'rant', text: 't' }],
    ['blank text', { kind: 'bug', text: '  ' }],
    ['long text', { kind: 'bug', text: 'x'.repeat(5001) }],
    ['unknown key', { kind: 'bug', text: 't', token: 'x' }],
    ['unknown client key', { kind: 'bug', text: 't', client: { token: 'x' } }],
    ['non-ULID thread', { kind: 'bug', text: 't', threadId: 'abc' }],
    ['non-ULID agent', { kind: 'bug', text: 't', agentId: 'abc' }],
    ['NUL in text', { kind: 'bug', text: 'a\u0000b' }],
    ['NUL in client', { kind: 'bug', text: 't', client: { userAgent: 'a\u0000' } }],
  ])('rejects %s with 400 and stores nothing', async (_name, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_argument' });
    expect(inserted).toEqual([]);
  });

  it('answers 429 with Retry-After at the limit and stores nothing', async () => {
    wait = WAIT_SECONDS;
    const res = await post({ kind: 'bug', text: 't' });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe(String(WAIT_SECONDS));
    expect(await res.json()).toMatchObject({ code: 'rate_limited' });
    expect(inserted).toEqual([]);
  });

  it('accepts again once the oldest counted report is over an hour old', async () => {
    wait = 0;
    expect((await post({ kind: 'other', text: 't' })).status).toBe(201);
  });

  it('answers 413 for an oversized body', async () => {
    expect((await post({ kind: 'bug', text: 'x'.repeat(60_000) })).status).toBe(413);
  });
});
