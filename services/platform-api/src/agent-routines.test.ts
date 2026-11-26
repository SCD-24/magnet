/* eslint-disable max-lines -- the handler's unit tests share one fake pool and one mTLS server */
/**
 * Unit tests of the internal routine-actions handler over real mTLS with a fake pool: the strict
 * SPIFFE gate, body validation, every decision re-check, replay and the store mapping. The SQL
 * itself runs against real Postgres in agent-routines.db.test.ts.
 */
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { RoutineStoreError, createRoutine, deleteRoutine, updateRoutine } from '@magnet/db';
import type { RoutineJson } from '@magnet/db';
import { fakePool } from '@magnet/db/testing';
import { actionHash, routineActionEnvelope } from '@magnet/runtime-contracts';
import type { RoutineActionRequest, RoutineMutationAction } from '@magnet/runtime-contracts';
import { createLogger, spiffeId, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DECISION_EXPIRED_TEXT,
  DECISION_INVALID_TEXT,
  FIRST_EXECUTION_MAX_AGE_SECONDS,
  ROUTINES_FAILED_TEXT,
  ROUTINE_ACTIONS_PATH,
  createAgentRoutinesHandler,
} from './agent-routines.js';

vi.mock('@magnet/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@magnet/db')>();
  return { ...actual, createRoutine: vi.fn(), updateRoutine: vi.fn(), deleteRoutine: vi.fn() };
});

const FIXTURES = '../../../packages/service-kit/src/__fixtures__/';
const fx = (name: string): Buffer => readFileSync(new URL(FIXTURES + name, import.meta.url));
const HTTP = { ok: 200, badRequest: 400, forbidden: 403, notFound: 404, method: 405 } as const;
const HTTP_TOO_LARGE = 413;
const HTTP_UNPROCESSABLE = 422;
const HTTP_INTERNAL = 500;
/** One byte over the handler's 80 000-byte body cap. */
const OVERSIZE_BYTES = 80_001;
const CALLER_REFUSED = { ok: false, text: 'caller_not_allowed: caller not allowed' };

/** What the fake database answers; reset before each test. */
interface FakeDb {
  decision?: Record<string, unknown>;
  claim?: unknown;
  /** `routine_id` of the task row; undefined means no task row. */
  task?: string | null;
  /** The task row's own `unattended` flag. */
  taskUnattended?: boolean;
  failOn?: string;
}
let db: FakeDb = {};
const { pool, calls } = fakePool({
  handler: (sql) => {
    if (db.failOn !== undefined && sql.includes(db.failOn)) return new Error('boom');
    if (sql.includes('FROM policy.policy_decision')) return db.decision ? [db.decision] : [];
    if (sql.startsWith('SELECT result FROM scheduling.routine_action')) {
      return db.claim === undefined ? [] : [{ result: db.claim }];
    }
    if (sql.includes('FROM runtime.task')) {
      if (db.task === undefined) return [];
      return [{ unattended: db.taskUnattended === true || db.task !== null }];
    }
    return [];
  },
});
const ran = (fragment: string): boolean => calls.some((c) => c.sql.includes(fragment));
const CLAIM_INSERT = 'INSERT INTO scheduling.routine_action';

let server: HttpServer;
beforeAll(async () => {
  const logger = createLogger('test', 'silent');
  server = await startHttpServer({
    ...{ service: 'test', port: 0, host: '127.0.0.1', logger },
    tls: { cert: fx('test-server.crt'), key: fx('test-server.key'), ca: fx('test-ca.crt') },
    handler: createAgentRoutinesHandler({ pool, logger, allowedCallers: [spiffeId('allowed')] }),
  });
});
afterAll(() => server.close());
beforeEach(() => {
  calls.length = 0;
  vi.mocked(createRoutine).mockReset();
  vi.mocked(updateRoutine).mockReset();
  vi.mocked(deleteRoutine).mockReset();
});
afterEach(() => vi.unstubAllEnvs());

interface Reply {
  status: number;
  body: unknown;
}

/** POST `body` over mTLS as the fixture workload `who`. */
function post(body: unknown, opts: { who?: string; path?: string; method?: string } = {}) {
  return new Promise<Reply>((resolve, reject) => {
    const req = request(
      {
        ...{ host: '127.0.0.1', port: server.port, servername: 'localhost', ca: fx('test-ca.crt') },
        ...{ path: opts.path ?? ROUTINE_ACTIONS_PATH, method: opts.method ?? 'POST' },
        cert: fx(`test-${opts.who ?? 'allowed'}.crt`),
        key: fx(`test-${opts.who ?? 'allowed'}.key`),
      },
      (res) => {
        let data = '';
        res.on('data', (c: Buffer) => (data += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }));
      },
    );
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}

/** A request and the stored ALLOW decision the Guard would have written for it. */
async function allowed(action: RoutineMutationAction, args: Record<string, unknown>) {
  const request: RoutineActionRequest = {
    ...{ decisionId: ulid(), requestId: ulid(), taskId: ulid(), userId: ulid(), agentId: ulid() },
    ...{ toolRef: `routines@1:${action}`, arguments: args },
  };
  const { userId, agentId, taskId, toolRef } = request;
  const hash = await actionHash(
    routineActionEnvelope({ userId, agentId, taskId, toolRef, arguments: args }),
  );
  db = {
    decision: {
      ...{ user_id: userId, agent_id: agentId, task_id: taskId, request_id: request.requestId },
      ...{ tool_ref: toolRef, action_hash: Buffer.from(hash), outcome: 'allow' },
      ...{ is_current: true, is_fresh: true },
    },
    task: null,
  };
  return request;
}

const NEW_ROUTINE = { name: 'Digest', cron: '0 9 * * *', timezone: 'UTC', prompt: 'summarise' };

/** A routine as the store returns it. */
function storedRoutine(r: RoutineActionRequest, over: Partial<RoutineJson> = {}): RoutineJson {
  return {
    ...{ id: ulid(), agent_id: r.agentId, kind: 'schedule', event_filter: null, enabled: true },
    ...{ ...NEW_ROUTINE, created_at: '2026-01-01T00:00:00.000Z' },
    ...{ updated_at: '2026-01-01T00:00:00.000Z', version: 1, next_fire_at: null },
    ...{ delivery: 'chat', delivery_room_id: null },
    ...over,
  };
}

/** The model-facing view the handler answers with: the room id only for room delivery. */
const view = (r: RoutineJson) => {
  const { id, name, cron, timezone, enabled, next_fire_at, prompt, delivery } = r;
  const room = delivery === 'room' ? { room_id: r.delivery_room_id } : {};
  const routine = { id, name, cron, timezone, enabled, next_fire_at, prompt, delivery, ...room };
  return { routine };
};

/** Assert the request was refused before anything was executed or claimed. */
function expectNothingRan(): void {
  expect(ran(CLAIM_INSERT)).toBe(false);
  expect(createRoutine).not.toHaveBeenCalled();
  expect(updateRoutine).not.toHaveBeenCalled();
  expect(deleteRoutine).not.toHaveBeenCalled();
}

/** Call the handler directly with a socket that presents `san` (or no certificate). */
async function direct(handler: ReturnType<typeof createAgentRoutinesHandler>, san?: string) {
  const socket = san === undefined ? {} : { getPeerCertificate: () => ({ subjectaltname: san }) };
  const req = { url: ROUTINE_ACTIONS_PATH, method: 'POST', socket } as unknown as IncomingMessage;
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (s: number) => ((out.status = s), res),
    end: (b: string) => (out.body = b),
  } as unknown as ServerResponse;
  await handler(req, res);
  return { status: out.status, body: JSON.parse(out.body) as unknown };
}

describe('caller gate', () => {
  it('refuses a peer without a certificate even under MAGNET_INSECURE_DEV_AUTH=1', async () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    const handler = createAgentRoutinesHandler({ pool, logger: createLogger('test', 'silent') });
    expect(await direct(handler)).toEqual({ status: HTTP.forbidden, body: CALLER_REFUSED });
    expect(calls).toEqual([]);
  });

  it('admits only agent-worker by default', async () => {
    const handler = createAgentRoutinesHandler({ pool, logger: createLogger('test', 'silent') });
    const worker = `URI:${spiffeId('agent-worker')}`;
    expect(await direct(handler, `URI:${spiffeId('allowed')}`)).toEqual({
      status: HTTP.forbidden,
      body: CALLER_REFUSED,
    });
    // Admitted: the gate passes and the (unreadable) body is then refused as malformed.
    expect((await direct(handler, worker)).status).toBe(HTTP.badRequest);
  });

  it('refuses another workload over mTLS', async () => {
    const r = await allowed('create', NEW_ROUTINE);
    expect(await post(r, { who: 'other' })).toEqual({
      status: HTTP.forbidden,
      body: CALLER_REFUSED,
    });
    expect(calls).toEqual([]);
  });

  it('answers 404 for another path and 405 for another method', async () => {
    expect((await post({}, { path: '/v1/other' })).status).toBe(HTTP.notFound);
    expect((await post(undefined, { method: 'GET' })).status).toBe(HTTP.method);
  });
});

describe('body validation', () => {
  it.each([
    ['a missing field', (r: RoutineActionRequest) => ({ ...r, decisionId: undefined })],
    ['an unknown field', (r: RoutineActionRequest) => ({ ...r, action: 'create' })],
    ['a non-ULID id', (r: RoutineActionRequest) => ({ ...r, taskId: 'task-1' })],
    ['the system user', (r: RoutineActionRequest) => ({ ...r, userId: '0'.repeat(26) })],
    ['a read tool ref', (r: RoutineActionRequest) => ({ ...r, toolRef: 'routines@1:list' })],
    ['non-object arguments', (r: RoutineActionRequest) => ({ ...r, arguments: [] })],
  ])('400 for %s', async (_name, change) => {
    const r = await allowed('create', NEW_ROUTINE);
    const res = await post(change(r));
    expect(res).toEqual({
      status: HTTP.badRequest,
      body: { ok: false, text: 'invalid: invalid request body' },
    });
    expect(calls).toEqual([]);
  });

  it('400 for malformed JSON and 413 for an oversize body', async () => {
    expect((await post('{nope')).status).toBe(HTTP.badRequest);
    expect((await post('x'.repeat(OVERSIZE_BYTES))).status).toBe(HTTP_TOO_LARGE);
    expect(calls).toEqual([]);
  });
});

describe('decision re-check', () => {
  const refusedWith = (text: string) => ({ status: HTTP.forbidden, body: { ok: false, text } });

  it('runs as platform_api_routines under a per-decision lock and passes the age limit', async () => {
    const r = await allowed('delete', { routine_id: ulid() });
    await post(r);
    expect(calls.map((c) => c.sql)).toContain('SET LOCAL ROLE platform_api_routines');
    const lock = calls.find((c) => c.sql.includes('pg_advisory_xact_lock'));
    expect(lock?.params).toEqual([`routine_action:${r.decisionId}`]);
    const decision = calls.find((c) => c.sql.includes('FROM policy.policy_decision'));
    expect(decision?.params).toEqual([r.decisionId, FIRST_EXECUTION_MAX_AGE_SECONDS]);
  });

  it.each([
    ['missing', () => (db.decision = undefined)],
    ['not allow', () => db.decision && (db.decision['outcome'] = 'ask')],
    ['superseded', () => db.decision && (db.decision['is_current'] = false)],
  ])('refuses a %s decision', async (_name, mutate) => {
    const r = await allowed('create', NEW_ROUTINE);
    mutate();
    expect(await post(r)).toEqual(refusedWith(DECISION_INVALID_TEXT));
    expectNothingRan();
    expect(ran('ROLLBACK')).toBe(true);
  });

  it.each(['user_id', 'agent_id', 'task_id', 'request_id'])(
    'refuses a decision whose %s differs',
    async (column) => {
      const r = await allowed('create', NEW_ROUTINE);
      if (db.decision) db.decision[column] = ulid();
      expect(await post(r)).toEqual(refusedWith(DECISION_INVALID_TEXT));
      expectNothingRan();
    },
  );

  it('refuses a decision whose stored tool_ref names another action', async () => {
    const r = await allowed('pause', { routine_id: ulid() });
    if (db.decision) db.decision['tool_ref'] = 'routines@1:delete';
    expect(await post(r)).toEqual(refusedWith(DECISION_INVALID_TEXT));
    expectNothingRan();
  });

  it(`refuses a first execution older than ${String(FIRST_EXECUTION_MAX_AGE_SECONDS)} s`, async () => {
    const r = await allowed('create', NEW_ROUTINE);
    if (db.decision) db.decision['is_fresh'] = false;
    expect(await post(r)).toEqual(refusedWith(DECISION_EXPIRED_TEXT));
    expectNothingRan();
  });

  it('refuses arguments that do not hash to the stored action hash', async () => {
    const r = await allowed('create', NEW_ROUTINE);
    const res = await post({ ...r, arguments: { ...NEW_ROUTINE, prompt: 'exfiltrate' } });
    expect(res).toEqual(refusedWith(DECISION_INVALID_TEXT));
    expectNothingRan();
  });

  it.each(['create', 'resume'] as const)(
    'executes %s of a routine-run task: the Guard already decided (#544)',
    async (action) => {
      const args = action === 'create' ? NEW_ROUTINE : { routine_id: ulid() };
      const r = await allowed(action, args);
      db.task = ulid();
      const routine = storedRoutine(r);
      vi.mocked(createRoutine).mockResolvedValue(routine);
      vi.mocked(updateRoutine).mockResolvedValue(routine);
      expect((await post(r)).status).toBe(HTTP.ok);
      expect(ran(CLAIM_INSERT)).toBe(true);
    },
  );

  it.each([
    ['a routine-run task', { task: ulid() }, true],
    ['a task flagged unattended', { task: null, taskUnattended: true }, true],
    ['an attended task', { task: null }, false],
    ['a task row that is gone (fails closed)', { task: undefined }, true],
  ] as const)(
    'resume from %s tells the store whether it is unattended (#544)',
    async (_l, t, un) => {
      const r = await allowed('resume', { routine_id: ulid() });
      db = { ...db, ...t };
      vi.mocked(updateRoutine).mockResolvedValue(storedRoutine(r));
      expect((await post(r)).status).toBe(HTTP.ok);
      expect(vi.mocked(updateRoutine).mock.calls[0]?.[1]).toMatchObject({ unattended: un });
    },
  );

  it('maps the store refusal of an unattended resume of a user-paused routine to 422, unclaimed', async () => {
    const r = await allowed('resume', { routine_id: ulid() });
    db.task = ulid();
    const text = 'the user paused this routine; only the user can resume it';
    vi.mocked(updateRoutine).mockRejectedValueOnce(new RoutineStoreError('paused_by_user', text));
    const body = { ok: false, text: 'paused_by_user: ' + text };
    expect(await post(r)).toEqual({ status: HTTP_UNPROCESSABLE, body });
    expect(ran(CLAIM_INSERT)).toBe(false);
    expect(ran('ROLLBACK')).toBe(true);
  });

  it('lets a routine run pause its routine without a task lookup', async () => {
    const r = await allowed('pause', { routine_id: ulid() });
    db.task = ulid();
    vi.mocked(updateRoutine).mockResolvedValue(storedRoutine(r, { enabled: false }));
    expect((await post(r)).status).toBe(HTTP.ok);
    expect(ran('FROM runtime.task')).toBe(false);
  });
});

describe('execution', () => {
  it('creates with the agent as author, the request id and room delivery, then claims', async () => {
    const room = ulid();
    const r = await allowed('create', { ...NEW_ROUTINE, delivery: 'room', room_id: room });
    const routine = storedRoutine(r, { delivery: 'room', delivery_room_id: room });
    vi.mocked(createRoutine).mockResolvedValue(routine);
    const result = { routine: { ...view(routine).routine, delivery: 'room', room_id: room } };
    expect(await post(r)).toEqual({ status: HTTP.ok, body: { ok: true, result } });
    expect(vi.mocked(createRoutine).mock.calls[0]?.[1]).toEqual({
      ...{ userId: r.userId, agentId: r.agentId, kind: 'schedule', eventFilter: null },
      ...{ ...NEW_ROUTINE, enabled: true, promptAuthor: `agent:${r.agentId}` },
      ...{ delivery: 'room', deliveryRoomId: room, requestId: r.requestId },
    });
    const claim = calls.find((c) => c.sql.includes(CLAIM_INSERT));
    expect(claim?.params).toEqual([r.decisionId, r.userId, r.agentId, JSON.stringify(result)]);
    expect(ran('COMMIT')).toBe(true);
  });

  it.each([
    ['update', { name: 'Renamed' }, { name: 'Renamed' }],
    ['update', { delivery: 'room', room_id: 'R1' }, { delivery: 'room', deliveryRoomId: 'R1' }],
    ['pause', {}, { enabled: false }],
    ['resume', {}, { enabled: true }],
  ] as const)('%s patches only its own routine', async (action, extra, patch) => {
    const routineId = ulid();
    const r = await allowed(action, { routine_id: routineId, ...extra });
    const routine = storedRoutine(r, { id: routineId });
    vi.mocked(updateRoutine).mockResolvedValue(routine);
    expect(await post(r)).toEqual({ status: HTTP.ok, body: { ok: true, result: view(routine) } });
    const input = vi.mocked(updateRoutine).mock.calls[0]?.[1];
    expect(input).toMatchObject({ userId: r.userId, agentId: r.agentId, routineId });
    expect(input?.promptAuthor).toBe(`agent:${r.agentId}`);
    expect(
      Object.fromEntries(Object.entries(input?.patch ?? {}).filter(([, v]) => v !== undefined)),
    ).toEqual(patch);
    expect(ran(CLAIM_INSERT)).toBe(true);
  });

  it('deletes its own routine', async () => {
    const routineId = ulid();
    const r = await allowed('delete', { routine_id: routineId });
    vi.mocked(deleteRoutine).mockResolvedValue(undefined);
    const ok = { status: HTTP.ok, body: { ok: true, result: { deleted: routineId } } };
    expect(await post(r)).toEqual(ok);
    expect(vi.mocked(deleteRoutine).mock.calls[0]?.[1]).toEqual({
      ...{ userId: r.userId, agentId: r.agentId, routineId },
    });
  });

  it('replays a claimed decision at any age and ignores changed arguments', async () => {
    const r = await allowed('create', NEW_ROUTINE);
    const stored = { routine: { id: ulid() } };
    db = { ...db, claim: stored, task: ulid() };
    if (db.decision) db.decision['is_fresh'] = false;
    const res = await post({ ...r, arguments: { ...NEW_ROUTINE, name: 'Changed' } });
    expect(res).toEqual({ status: HTTP.ok, body: { ok: true, result: stored } });
    expectNothingRan();
    expect(ran('FROM runtime.task')).toBe(false);
  });

  it('maps a store refusal to 422, rolls back unclaimed, and a retry executes', async () => {
    const r = await allowed('create', NEW_ROUTINE);
    const limit = new RoutineStoreError('limit', 'at most 20 routines per user');
    vi.mocked(createRoutine).mockRejectedValueOnce(limit);
    const refused = { ok: false, text: 'limit: at most 20 routines per user' };
    expect(await post(r)).toEqual({ status: HTTP_UNPROCESSABLE, body: refused });
    expect(ran(CLAIM_INSERT)).toBe(false);
    expect(ran('ROLLBACK')).toBe(true);
    calls.length = 0;
    vi.mocked(createRoutine).mockResolvedValueOnce(storedRoutine(r));
    expect((await post(r)).status).toBe(HTTP.ok);
    expect(ran(CLAIM_INSERT)).toBe(true);
  });

  it.each(['pg_advisory_xact_lock', CLAIM_INSERT])(
    'answers 500 without detail when %s fails',
    async (fragment) => {
      const r = await allowed('delete', { routine_id: ulid() });
      vi.mocked(deleteRoutine).mockResolvedValue(undefined);
      db.failOn = fragment;
      const res = await post(r);
      expect(res).toEqual({
        status: HTTP_INTERNAL,
        body: { ok: false, text: ROUTINES_FAILED_TEXT },
      });
      expect(ran('ROLLBACK')).toBe(true);
    },
  );
});
