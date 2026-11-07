import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const USER = ulid();
const OTHER = ulid();
const TASK = ulid();
const THREAD = ulid();
const AGENT = ulid();
const NONE = { rows: [], rowCount: 0 };

interface FakeDb {
  /** Owner of the task.created event, or null when the task does not exist. */
  owner: string | null;
  finished: boolean;
  stored: string | null;
  inserts: unknown[][];
}

/** A pool whose clients answer the task-feedback SQL from `db`, scoped by the user param. */
function fakePool(db: FakeDb): pg.Pool {
  const query = vi.fn((sql: string, p: unknown[] = []) => {
    if (sql.includes("type = 'task.created'")) {
      const row = { agent_id: AGENT, thread_id: THREAD, finished: db.finished };
      return Promise.resolve(db.owner === p[1] ? { rows: [row], rowCount: 1 } : NONE);
    }
    if (sql.includes('INSERT INTO event_log.event')) {
      db.inserts.push(p);
      if (db.stored !== null) return Promise.resolve(NONE);
      db.stored = JSON.parse(p[3] as string).verdict;
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (sql.includes("type = 'task.feedback'")) {
      return Promise.resolve({ rows: [{ verdict: db.stored }], rowCount: 1 });
    }
    return Promise.resolve(NONE);
  });
  const connect = () => Promise.resolve({ query, release: vi.fn() });
  return { connect } as unknown as pg.Pool;
}

const db: FakeDb = { owner: USER, finished: true, stored: null, inserts: [] };
let server: HttpServer;
let base: string;

const vote = (body: unknown, task = TASK, auth = 'good-a'): Promise<Response> =>
  fetch(`${base}/v1/tasks/${task}/feedback`, {
    method: 'POST',
    headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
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
      pool: fakePool(db),
      webOrigin: 'https://app.example',
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => Object.assign(db, { owner: USER, finished: true, stored: null, inserts: [] }));

describe('POST /v1/tasks/:taskId/feedback', () => {
  it('records the first vote with the task’s thread and agent', async () => {
    const res = await vote({ verdict: 'up' });
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toEqual({ taskId: TASK, verdict: 'up' });
    expect(db.inserts).toHaveLength(1);
    expect(JSON.parse(db.inserts[0]?.[3] as string)).toEqual({
      taskId: TASK,
      threadId: THREAD,
      agentId: AGENT,
      verdict: 'up',
    });
  });

  it('answers a repeat with the first verdict and does not overwrite', async () => {
    await vote({ verdict: 'up' });
    const again = await vote({ verdict: 'down' });
    expect(again.status).toBe(HTTP_OK);
    expect(await again.json()).toEqual({ taskId: TASK, verdict: 'up' });
    expect(db.stored).toBe('up');
  });

  it('is 404 for an unknown task and another tenant’s task, inserting nothing', async () => {
    db.owner = null;
    expect((await vote({ verdict: 'up' })).status).toBe(HTTP_NOT_FOUND);
    db.owner = OTHER;
    expect((await vote({ verdict: 'up' })).status).toBe(HTTP_NOT_FOUND);
    expect(db.inserts).toHaveLength(0);
  });

  it('is 409 task_not_finished while the task has no completed or failed event', async () => {
    db.finished = false;
    const res = await vote({ verdict: 'down' });
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({
      error: 'task_not_finished',
      code: 'task_not_finished',
    });
    expect(db.inserts).toHaveLength(0);
  });

  it('is 400 for a bad verdict, a bad body or a non-ULID task id', async () => {
    for (const body of [{ verdict: 'meh' }, {}, { verdict: 'up', userId: OTHER }, 'not json']) {
      expect((await vote(body)).status).toBe(HTTP_BAD_REQUEST);
    }
    expect((await vote({ verdict: 'up' }, 'nope')).status).toBe(HTTP_BAD_REQUEST);
    expect(db.inserts).toHaveLength(0);
  });
});
