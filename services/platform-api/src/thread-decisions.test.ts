import { ThreadDecisions } from '@magnet/api-contract';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';
import { isThreadRoute } from './thread-routes.js';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const USER = ulid();
const AGENT = ulid();
const THREAD = ulid();
const DECISION = ulid();
const CREATED = new Date('2026-11-30T10:00:00.123Z');
const PATH = `/v1/threads/${THREAD}/decisions`;

type Row = Record<string, unknown>;

const db = {
  rows: [] as Row[],
  queries: [] as [string, unknown[]][],
};

const client = {
  query: (sql: string, p: unknown[] = []) => {
    const mine = sql.includes('FROM runtime.decision_record');
    if (mine) db.queries.push([sql, p]);
    const rows = mine ? db.rows : [];
    return Promise.resolve({ rows, rowCount: rows.length });
  },
  release: (): void => undefined,
};
const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;

let server: HttpServer;
let base: string;
const call = (method: string, path: string, body?: unknown): Promise<Response> =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const list = (path = PATH): Promise<Response> => call('GET', path);

const row = (labels: number, more: Row = {}): Row => ({
  ...{ id: DECISION, text: 'we use <b>Postgres</b>', source: 'agent', agent_id: AGENT },
  ...{ created_at: CREATED, labels },
  ...more,
});

beforeAll(async () => {
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER }, USER),
      agents: stubAgents(() => ({})),
      pool,
      webOrigin: 'https://app.example',
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => {
  db.rows = [];
  db.queries = [];
});

describe('GET /v1/threads/:id/decisions', () => {
  it('answers an empty list for a thread with no records', async () => {
    const res = await list();
    expect(res.status).toBe(HTTP_OK);
    expect(ThreadDecisions.parse(await res.json())).toEqual({ decisions: [] });
  });

  it('answers the contract shape, with tainted true only when a label is stored', async () => {
    db.rows = [row(1), row(0, { id: ulid(), source: 'user', agent_id: null })];
    const body = ThreadDecisions.parse(await (await list()).json());
    expect(body.decisions).toEqual([
      {
        ...{ id: DECISION, text: 'we use <b>Postgres</b>', source: 'agent', agentId: AGENT },
        ...{ createdAt: CREATED.toISOString(), tainted: true },
      },
      expect.objectContaining({ source: 'user', agentId: null, tainted: false }),
    ]);
  });

  it('never answers the label array', async () => {
    db.rows = [row(2)];
    const text = await (await list()).text();
    expect(text).not.toContain('taint"');
    expect(text).not.toContain('web');
  });

  it('reads one thread, bound to the caller and capped at 50, in order', async () => {
    await list();
    expect(db.queries).toHaveLength(1);
    const [sql, params] = db.queries[0] ?? ['', []];
    expect(params).toEqual([THREAD]);
    expect(sql).toContain("user_id = current_setting('app.user_id', true)");
    expect(sql).toContain('thread_id = $1');
    expect(sql).toContain('ORDER BY created_at, id LIMIT 50');
  });

  it('rejects a thread id that is not a ULID with 400 and reads nothing', async () => {
    expect((await list('/v1/threads/nope/decisions')).status).toBe(HTTP_BAD_REQUEST);
    expect(db.queries).toEqual([]);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('has no %s route on the path', async (method) => {
    const res = await call(method, PATH, {});
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(db.queries).toEqual([]);
  });

  it('has no delete route for one record', async () => {
    const res = await call('DELETE', `${PATH}/${DECISION}`);
    expect(res.status).toBe(HTTP_NOT_FOUND);
  });
});

describe('isThreadRoute for decisions', () => {
  it.each([
    ['GET', PATH, true],
    ['POST', PATH, false],
    ['PATCH', PATH, false],
    ['DELETE', PATH, false],
    ['GET', `${PATH}/${DECISION}`, false],
  ])('%s %s -> %s', (method, path, expected) => {
    expect(isThreadRoute(method, path)).toBe(expected);
  });
});
