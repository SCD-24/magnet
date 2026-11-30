import type { Client } from '@connectrpc/connect';
import { ForkThreadResponse, ThreadContextUsage, ThreadState } from '@magnet/api-contract';
import type { ModelGateway } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';
import { callUse } from './thread-context.js';
import { isThreadRoute } from './thread-routes.js';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_ACCEPTED = 202;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const USER = ulid();
const AGENT = ulid();
const THREAD = ulid();
const ROOM = ulid();
const MESSAGE = ulid();
const CUTOFF = new Date('2026-11-30T10:00:00.123Z');
const WINDOW = 1_000_000;

type Row = Record<string, unknown>;

/** In-memory stand-ins for the tables the thread routes read and write. */
const db = {
  states: new Map<string, Row>(),
  agents: new Map<string, string>(),
  rooms: new Set<string>(),
  members: new Set<string>(),
  messages: new Map<string, Date>(),
  calls: [] as Row[],
  inserted: [] as unknown[][],
  roles: [] as string[],
};

/** The row an UPDATE of the thread state writes, or undefined when the version is stale. */
function update(p: unknown[]): Row | undefined {
  const row = db.states.get(String(p[0]));
  if (row === undefined || row.version !== p[2]) return undefined;
  const next: Row = { ...row, version: Number(row.version) + 1 };
  if (p[3] === true) next.title = p[4];
  if (p[5] !== null) next.archived_at = p[5] === true ? CUTOFF : null;
  if (p[6] === true) next.goal = p[7];
  db.states.set(String(p[0]), next);
  return next;
}

function insert(p: unknown[]): Row | undefined {
  if (db.states.has(String(p[0]))) return undefined;
  const row: Row = {
    ...{ thread_id: p[0], agent_id: p[2], title: p[3], archived_at: p[4] === true ? CUTOFF : null },
    ...{ goal: p[5], parent_thread_id: null, parent_cutoff_at: null, version: 1 },
  };
  db.states.set(String(p[0]), row);
  return row;
}

const rowsOf = (row: Row | undefined): Row[] => (row === undefined ? [] : [row]);

/** Answers the statements of thread-store.ts, agent-threads.ts and thread-context.ts. */
function answer(sql: string, p: unknown[]): Row[] {
  if (sql.includes('ORDER BY a.rank')) {
    const agent = db.agents.get(String(p[1]));
    return agent === undefined ? [] : [{ agent_id: agent }];
  }
  if (sql.includes('FROM runtime.room WHERE')) return db.rooms.has(String(p[0])) ? [{}] : [];
  if (sql.includes('FROM registry.agent WHERE')) {
    return [...db.agents.values()].includes(String(p[0])) ? [{}] : [];
  }
  if (sql.includes('FROM runtime.room_member'))
    return db.members.has(`${p[0]}:${p[1]}`) ? [{}] : [];
  if (sql.startsWith('SELECT thread_id')) return rowsOf(db.states.get(String(p[0])));
  if (sql.startsWith('UPDATE runtime.thread_state')) return rowsOf(update(p));
  if (sql.includes('ON CONFLICT (user_id, thread_id) DO NOTHING')) return rowsOf(insert(p));
  if (sql.includes('date_trunc')) {
    const at = db.messages.get(String(p[1]));
    return at === undefined ? [] : [{ cutoff: at }];
  }
  if (sql.includes(') AS title')) return [{ title: 'Plan the trip' }];
  if (sql.includes("'step.model_call'")) return db.calls;
  if (sql.startsWith('SET LOCAL ROLE')) db.roles.push(sql);
  if (sql.startsWith('INSERT INTO')) db.inserted.push([sql, ...p]);
  return [];
}

const client = {
  query: (sql: string, p: unknown[] = []) => Promise.resolve({ rows: answer(sql, p), rowCount: 1 }),
  release: (): void => undefined,
};
const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
const models = {
  listModels: () =>
    Promise.resolve({ models: [{ provider: 'p1', model: 'm1', contextLength: WINDOW }] }),
} as unknown as Client<typeof ModelGateway>;

let server: HttpServer;
let base: string;
const call = (method: string, path: string, body?: unknown): Promise<Response> =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
      models,
      webOrigin: 'https://app.example',
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => {
  db.states.clear();
  db.agents.clear();
  db.rooms.clear();
  db.members.clear();
  db.messages.clear();
  db.calls = [];
  db.inserted = [];
  db.roles = [];
  db.agents.set(THREAD, AGENT);
  db.rooms.add(ROOM);
});

describe('GET /v1/threads/:id/state', () => {
  it('answers the defaults (version 0) for a thread with no stored state', async () => {
    const res = await call('GET', `/v1/threads/${THREAD}/state`);
    expect(res.status).toBe(HTTP_OK);
    expect(ThreadState.parse(await res.json())).toMatchObject({ thread_id: THREAD, version: 0 });
  });

  it('rejects a thread id that is not a ULID', async () => {
    expect((await call('GET', '/v1/threads/nope/state')).status).toBe(HTTP_BAD_REQUEST);
  });
});

describe('PATCH /v1/threads/:id', () => {
  it('creates the state at version 0, then updates it at version 1', async () => {
    const first = await call('PATCH', `/v1/threads/${THREAD}`, {
      title: 'Trip',
      expected_version: 0,
    });
    expect(first.status).toBe(HTTP_OK);
    expect(ThreadState.parse(await first.json())).toMatchObject({ agent_id: AGENT, version: 1 });
    const body = { archived: true, goal: 'Book flights', expected_version: 1 };
    const second = ThreadState.parse(
      await (await call('PATCH', `/v1/threads/${THREAD}`, body)).json(),
    );
    expect(second).toMatchObject({ title: 'Trip', goal: 'Book flights', version: 2 });
    expect(second.archived_at).not.toBeNull();
  });

  it('answers 409 with the current state when expected_version is stale', async () => {
    await call('PATCH', `/v1/threads/${THREAD}`, { title: 'Trip', expected_version: 0 });
    const res = await call('PATCH', `/v1/threads/${THREAD}`, { title: 'X', expected_version: 0 });
    expect(res.status).toBe(HTTP_CONFLICT);
    const body = (await res.json()) as { code: string; state: unknown };
    expect(body.code).toBe('version_conflict');
    expect(ThreadState.parse(body.state)).toMatchObject({ title: 'Trip', version: 1 });
  });

  it.each([
    ['no expected_version', { title: 'x' }],
    ['an unknown key', { title: 'x', expected_version: 0, other: 1 }],
    ['an empty title', { title: '', expected_version: 0 }],
    ['a negative version', { expected_version: -1 }],
  ])('rejects %s with 400', async (_name, body) => {
    expect((await call('PATCH', `/v1/threads/${THREAD}`, body)).status).toBe(HTTP_BAD_REQUEST);
    expect(db.states.size).toBe(0);
  });

  it('answers 404 for a thread that is not the caller’s 1:1 thread', async () => {
    const res = await call('PATCH', `/v1/threads/${ulid()}`, { title: 'x', expected_version: 0 });
    expect(res.status).toBe(HTTP_NOT_FOUND);
  });

  it("sets a room's goal (no agent) but not its title or archive", async () => {
    const goal = await call('PATCH', `/v1/threads/${ROOM}`, { goal: 'Ship', expected_version: 0 });
    expect(ThreadState.parse(await goal.json())).toMatchObject({ agent_id: null, goal: 'Ship' });
    const title = await call('PATCH', `/v1/threads/${ROOM}`, { title: 'x', expected_version: 1 });
    expect(title.status).toBe(HTTP_BAD_REQUEST);
    expect(await title.json()).toMatchObject({ fields: { title: [expect.any(String)] } });
  });
});

describe('POST /v1/threads/:id:fork', () => {
  const fork = (body: unknown, thread = THREAD) => call('POST', `/v1/threads/${thread}:fork`, body);

  it('creates a fork cut at the message, titled after its parent', async () => {
    db.messages.set(MESSAGE, CUTOFF);
    const res = await fork({ agentId: AGENT, atMessageId: MESSAGE });
    expect(res.status).toBe(HTTP_CREATED);
    const { threadId } = ForkThreadResponse.parse(await res.json());
    const [sql, ...params] = db.inserted[0] ?? [];
    expect(String(sql)).toContain('parent_cutoff_at');
    expect(params).toEqual([threadId, USER, AGENT, 'Fork of Plan the trip', THREAD, CUTOFF]);
  });

  it.each([
    ['a message not in the thread', THREAD, AGENT],
    ['another agent', THREAD, ulid()],
    ['a room', ROOM, AGENT],
  ])('answers 404 for %s', async (_name, thread, agentId) => {
    const res = await fork({ agentId, atMessageId: ulid() }, thread);
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(db.inserted).toEqual([]);
  });

  it.each([
    ['a missing message id', { agentId: AGENT }],
    ['a malformed message id', { agentId: AGENT, atMessageId: 'x' }],
    ['a malformed agent id', { agentId: 'x', atMessageId: MESSAGE }],
  ])('rejects %s with 400', async (_name, body) => {
    expect((await fork(body)).status).toBe(HTTP_BAD_REQUEST);
  });
});

describe('POST /v1/threads/:id:compact', () => {
  const compact = (thread: string, body?: unknown) =>
    call('POST', `/v1/threads/${thread}:compact`, body);
  const payloadOf = (): unknown => JSON.parse(String(db.inserted[0]?.[3]));

  it("records a 1:1 request naming the thread's agent, as the event-insert role", async () => {
    const res = await compact(THREAD);
    expect(res.status).toBe(HTTP_ACCEPTED);
    expect(await res.json()).toEqual({ threadId: THREAD, agentId: AGENT });
    expect(db.roles).toEqual(['SET LOCAL ROLE platform_api_room_events']);
    expect(String(db.inserted[0]?.[0])).toContain("'thread.compact_requested'");
    expect(payloadOf()).toEqual({ threadId: THREAD, agentId: AGENT });
  });

  it('records a room request with no agent, or with a member', async () => {
    expect((await compact(ROOM, {})).status).toBe(HTTP_ACCEPTED);
    expect(payloadOf()).toEqual({ threadId: ROOM });
    db.members.add(`${ROOM}:${AGENT}`);
    expect((await compact(ROOM, { agentId: AGENT })).status).toBe(HTTP_ACCEPTED);
  });

  it.each([
    ['an unknown thread', ulid(), undefined],
    ['another agent of a 1:1 thread', THREAD, { agentId: ulid() }],
    ['an agent outside the room', ROOM, { agentId: ulid() }],
  ])('answers 404 for %s and records nothing', async (_name, thread, body) => {
    expect((await compact(thread, body)).status).toBe(HTTP_NOT_FOUND);
    expect(db.inserted).toEqual([]);
  });

  it('rejects a malformed body with 400', async () => {
    expect((await compact(THREAD, { agentId: 'x' })).status).toBe(HTTP_BAD_REQUEST);
    expect((await compact(THREAD, { other: 1 })).status).toBe(HTTP_BAD_REQUEST);
  });
});

describe('GET /v1/threads/:id/context', () => {
  const context = async (): Promise<ThreadContextUsage> =>
    ThreadContextUsage.parse(await (await call('GET', `/v1/threads/${THREAD}/context`)).json());
  const callRow = (provider: string) => ({
    payload: {
      model: 'm1',
      inputTokens: 900,
      callLog: [{ provider, model: 'm1', inputTokens: 500 }],
    },
    occurred_at: CUTOFF,
  });

  it('answers 0 tokens and an estimated window for a thread with no model call', async () => {
    expect(await context()).toEqual({
      inputTokens: 0,
      contextWindow: 200_000,
      model: null,
      at: null,
      estimated: true,
    });
  });

  it("reads the first call's input against the catalogue window", async () => {
    db.calls = [callRow('p1')];
    expect(await context()).toEqual({
      inputTokens: 500,
      contextWindow: WINDOW,
      model: 'm1',
      at: CUTOFF.toISOString(),
      estimated: false,
    });
  });

  it('estimates the window of a model the catalogue does not list', async () => {
    db.calls = [callRow('p2')];
    expect(await context()).toMatchObject({ contextWindow: 200_000, estimated: true });
  });
});

describe('callUse', () => {
  it('falls back to the step model and input when there is no call log', () => {
    expect(callUse({ model: 'm', inputTokens: 7 })).toEqual({
      provider: null,
      model: 'm',
      inputTokens: 7,
    });
    expect(callUse(null)).toBeNull();
  });
});

describe('isThreadRoute', () => {
  it.each([
    ['GET', `/v1/threads/${THREAD}/state`, true],
    ['PATCH', `/v1/threads/${THREAD}`, true],
    ['POST', `/v1/threads/${THREAD}:fork`, true],
    ['POST', `/v1/threads/${THREAD}:compact`, true],
    ['GET', `/v1/threads/${THREAD}/context`, true],
    ['GET', `/v1/threads/${THREAD}/events`, false],
    ['GET', `/v1/threads/${THREAD}`, false],
    ['POST', `/v1/threads/${THREAD}:other`, false],
  ])('%s %s -> %s', (method, path, expected) => {
    expect(isThreadRoute(method, path)).toBe(expected);
  });
});
