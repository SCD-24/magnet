import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const HTTP_ACCEPTED = 202;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const USER = ulid();
const OTHER = ulid();
const MINE = ulid();
const MINE2 = ulid();
const THEIRS = ulid();

/** Owner of each task.created event; a task absent here does not exist. */
const owners = new Map<string, string>();
const inserts: unknown[][] = [];
const roles: string[] = [];

/** A pool whose clients answer the ownership lookup from `owners`, scoped by the user param. */
function fakePool(): pg.Pool {
  const query = vi.fn((sql: string, p: unknown[] = []) => {
    if (sql.includes("type = 'task.created'")) {
      const ids = (p[0] as string[]).filter((id) => owners.get(id) === p[1]);
      return Promise.resolve({ rows: ids.map((task_id) => ({ task_id })), rowCount: ids.length });
    }
    if (sql.startsWith('SET LOCAL ROLE')) roles.push(sql);
    if (sql.includes('INSERT INTO event_log.event')) inserts.push(p);
    return Promise.resolve({ rows: [], rowCount: 1 });
  });
  const connect = () => Promise.resolve({ query, release: vi.fn() });
  return { connect } as unknown as pg.Pool;
}

let server: HttpServer;
let base: string;

const cancel = (body: unknown, auth: string | null = 'good-a'): Promise<Response> =>
  fetch(`${base}/v1/tasks:cancel`, {
    method: 'POST',
    headers: {
      ...(auth === null ? {} : { authorization: `Bearer ${auth}` }),
      'content-type': 'application/json',
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

beforeAll(async () => {
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER, b: OTHER }, USER),
      agents: stubAgents(() => ({})),
      pool: fakePool(),
      webOrigin: 'https://app.example',
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  owners.clear();
  owners.set(MINE, USER).set(MINE2, USER).set(THEIRS, OTHER);
  inserts.length = 0;
  roles.length = 0;
});

describe('POST /v1/tasks:cancel', () => {
  it('appends one task.cancel_requested for the deduplicated ids and answers 202', async () => {
    const res = await cancel({ task_ids: [MINE, MINE2, MINE] });
    expect(res.status).toBe(HTTP_ACCEPTED);
    expect(await res.json()).toEqual({ task_ids: [MINE, MINE2] });
    expect(roles).toEqual(['SET LOCAL ROLE platform_api_room_events']);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.[2]).toBe(USER);
    expect(JSON.parse(inserts[0]?.[1] as string)).toEqual({
      taskIds: [MINE, MINE2],
      reason: 'user',
    });
  });

  it('is 404 for the whole request when any id is unknown or another user’s, writing nothing', async () => {
    expect((await cancel({ task_ids: [MINE, ulid()] })).status).toBe(HTTP_NOT_FOUND);
    expect((await cancel({ task_ids: [MINE, THEIRS] })).status).toBe(HTTP_NOT_FOUND);
    expect(inserts).toHaveLength(0);
  });

  it('is 400 invalid_body for a bad body', async () => {
    const tooMany = Array.from({ length: 51 }, () => ulid());
    for (const body of [{}, { task_ids: [] }, { task_ids: ['nope'] }, { task_ids: tooMany }]) {
      const res = await cancel(body);
      expect(res.status).toBe(HTTP_BAD_REQUEST);
      expect(await res.json()).toMatchObject({ code: 'invalid_body' });
    }
    expect((await cancel({ task_ids: [MINE], user_id: OTHER })).status).toBe(HTTP_BAD_REQUEST);
    expect((await cancel('not json')).status).toBe(HTTP_BAD_REQUEST);
    expect(inserts).toHaveLength(0);
  });

  it('requires a signed-in caller', async () => {
    expect((await cancel({ task_ids: [MINE] }, null)).status).toBe(HTTP_UNAUTHORIZED);
    expect(inserts).toHaveLength(0);
  });
});
