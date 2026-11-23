import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';
import {
  STATUS_MIN_INTERVAL_MS,
  allowStatusRead,
  foldProgress,
  resetStatusLimiter,
} from './task-status.js';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_TOO_MANY = 429;
const USER = ulid();
const OTHER = ulid();
const TASK = ulid();
const AHEAD = ulid();
const T0 = new Date('2026-01-01T10:00:00.000Z');
const at = (s: number): Date => new Date(T0.getTime() + s * 1000);

type Ev = Parameters<typeof foldProgress>[0][number];
const ev = (type: string, s: number, more: Partial<Ev> = {}): Ev => ({
  type,
  occurred_at: at(s),
  request_id: null,
  approval_request_id: null,
  tool_ref: null,
  action: null,
  status: null,
  ...more,
});

interface FakeDb {
  /** Owner of every event; a task of another user is invisible to the caller. */
  owner: string;
  finished: boolean;
  ahead: boolean;
  events: Record<string, Ev[]>;
  queried: string[][];
}

function fakePool(db: FakeDb): pg.Pool {
  const query = vi.fn((sql: string, p: unknown[] = []) => {
    const none = { rows: [], rowCount: 0 };
    if (sql.includes('min(occurred_at)')) {
      if (db.owner !== p[1]) return Promise.resolve(none);
      const done = p[0] === TASK && db.finished;
      return Promise.resolve({
        rows: [{ started_at: T0, last_at: at(30), finished: done }],
        rowCount: 1,
      });
    }
    if (sql.includes('AS ahead_id')) {
      return Promise.resolve(db.ahead ? { rows: [{ ahead_id: AHEAD }], rowCount: 1 } : none);
    }
    if (sql.includes("type IN ('tool.started'")) {
      db.queried.push(p as string[]);
      return Promise.resolve({ rows: db.events[p[0] as string] ?? [], rowCount: 0 });
    }
    return Promise.resolve(none);
  });
  return { connect: () => Promise.resolve({ query, release: vi.fn() }) } as unknown as pg.Pool;
}

const db: FakeDb = { owner: USER, finished: false, ahead: false, events: {}, queried: [] };
let server: HttpServer;
let base: string;

const status = (task: string = TASK, auth = 'good-a'): Promise<Response> =>
  fetch(`${base}/v1/tasks/${task}/status`, { headers: { authorization: `Bearer ${auth}` } });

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
beforeEach(() => {
  resetStatusLimiter();
  Object.assign(db, { owner: USER, finished: false, ahead: false, events: {}, queried: [] });
});

describe('GET /v1/tasks/:taskId/status', () => {
  it('describes a running task: current tool, steps done and failed', async () => {
    db.events[TASK] = [
      ev('tool.started', 1, { request_id: 'r1', tool_ref: 'shell@1:run', action: 'run' }),
      ev('tool.outcome', 2, { request_id: 'r1', status: 'ok' }),
      ev('tool.started', 3, { request_id: 'r2', tool_ref: 'shell@1:run', action: 'run' }),
      ev('tool.outcome', 4, { request_id: 'r2', status: 'error' }),
      ev('tool.started', 5, { request_id: 'r3', tool_ref: 'computer@1:click', action: 'click' }),
    ];
    const res = await status();
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toEqual({
      asOf: expect.any(String),
      state: 'running',
      subject: {
        relation: 'own',
        visible: true,
        startedAt: T0.toISOString(),
        lastEventAt: at(30).toISOString(),
      },
      current: { toolRef: 'computer@1:click', action: 'click', startedAt: at(5).toISOString() },
      stepsDone: 1,
      stepsFailed: 1,
      approval: null,
    });
  });

  it('reports a pending approval and clears it once decided', async () => {
    db.events[TASK] = [
      ev('tool.started', 1, { request_id: 'r1', tool_ref: 'computer@1:click', action: 'click' }),
      ev('approval.requested', 2, { approval_request_id: 'r1' }),
    ];
    const asked = (await (await status()).json()) as { state: string; approval: unknown };
    expect(asked.state).toBe('awaiting_approval');
    expect(asked.approval).toEqual({ toolRef: 'computer@1:click', action: 'click' });
    resetStatusLimiter();
    db.events[TASK]?.push(ev('approval.decided', 3, { approval_request_id: 'r1' }));
    const decided = (await (await status()).json()) as { state: string; approval: unknown };
    expect(decided).toMatchObject({ state: 'running', approval: null });
  });

  it('describes the task ahead when the asked task is queued', async () => {
    db.ahead = true;
    db.events[AHEAD] = [
      ev('tool.started', 1, { request_id: 'r1', tool_ref: 'shell@1:run', action: 'run' }),
    ];
    const body = (await (await status()).json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      state: 'queued',
      subject: { relation: 'ahead', visible: true },
      current: { toolRef: 'shell@1:run' },
    });
    expect(db.queried[0]?.[0]).toBe(AHEAD);
  });

  it('says finished, with no subject, when the task has ended', async () => {
    db.finished = true;
    const body = await (await status()).json();
    expect(body).toMatchObject({ state: 'finished', subject: null, current: null, approval: null });
  });

  it('is 404 for an unknown or another user’s task and 400 for a bad id', async () => {
    db.owner = OTHER;
    expect((await status()).status).toBe(HTTP_NOT_FOUND);
    expect((await status('nope')).status).toBe(HTTP_BAD_REQUEST);
  });

  it('answers 429 with Retry-After for a second read within two seconds', async () => {
    expect((await status()).status).toBe(HTTP_OK);
    const again = await status();
    expect(again.status).toBe(HTTP_TOO_MANY);
    expect(again.headers.get('retry-after')).toBe('2');
  });

  it('needs a valid bearer token', async () => {
    expect((await status(TASK, 'bad')).status).toBeGreaterThanOrEqual(401);
  });
});

describe('allowStatusRead', () => {
  it('allows one read per key per interval and frees the key after it', () => {
    resetStatusLimiter();
    expect(allowStatusRead('k', 1000)).toBe(true);
    expect(allowStatusRead('k', 1000 + STATUS_MIN_INTERVAL_MS - 1)).toBe(false);
    expect(allowStatusRead('k', 1000 + STATUS_MIN_INTERVAL_MS)).toBe(true);
    expect(allowStatusRead('other', 1000)).toBe(true);
  });
});

describe('foldProgress', () => {
  it('does not count denied, expired or cancelled outcomes as done or failed', () => {
    const rows = ['denied', 'expired', 'cancelled'].map((s, i) =>
      ev('tool.outcome', i, { request_id: `r${String(i)}`, status: s }),
    );
    expect(foldProgress(rows)).toMatchObject({ stepsDone: 0, stepsFailed: 0, current: null });
  });

  it('clears an approval whose call ended without a decision (expired)', () => {
    const rows = [
      ev('tool.started', 0, { request_id: 'R1', tool_ref: 'shell@1:run', action: 'run' }),
      ev('approval.requested', 1, { approval_request_id: 'R1' }),
      ev('tool.outcome', 2, { request_id: 'R1', status: 'expired' }),
      ev('tool.started', 3, { request_id: 'R2', tool_ref: 'shell@1:run', action: 'run' }),
    ];
    expect(foldProgress(rows)).toMatchObject({
      approval: null,
      current: { toolRef: 'shell@1:run' },
    });
  });

  it('keeps an approval that is still open on its own call', () => {
    const rows = [
      ev('tool.started', 0, { request_id: 'R1', tool_ref: 'shell@1:run', action: 'run' }),
      ev('approval.requested', 1, { approval_request_id: 'R1' }),
      ev('tool.started', 2, { request_id: 'R2', tool_ref: 'shell@1:run', action: 'run' }),
      ev('tool.outcome', 3, { request_id: 'R2', status: 'ok' }),
    ];
    expect(foldProgress(rows).approval).toEqual({ toolRef: 'shell@1:run', action: 'run' });
  });
});
