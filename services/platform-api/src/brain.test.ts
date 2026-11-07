import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { BrainMode, GroupKind } from '@magnet/guard-proto';
import type { Agents, BrainAdmin, StatsResponse } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { toStatsJson } from './brain-map.js';
import { buildClients } from './clients.js';
import { createRoutes } from './routes.js';
import type { RoutesDeps } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const USER = ulid();
const AGENT = ulid();
const LESSON = ulid();

const METHODS = [
  'listLessons',
  'getLesson',
  'pinLesson',
  'updateLesson',
  'deleteLesson',
  'pauseGroup',
  'deleteGroup',
  'getModes',
  'setMode',
  'startOver',
  'stats',
] as const;
const rpc = Object.fromEntries(METHODS.map((m) => [m, vi.fn()])) as Record<
  (typeof METHODS)[number],
  ReturnType<typeof vi.fn>
>;
const brainAdmin = rpc as unknown as Client<typeof BrainAdmin>;
const getAgent = vi.fn();
const agents = { getAgent, listAgents: vi.fn() } as unknown as Client<typeof Agents>;

const states = { candidate: 1, active: 2, strong: 3, archived: 4, deleted: 5 };
const lessonRpc = {
  id: LESSON,
  group: { kind: GroupKind.PROGRAM, name: 'git' },
  template: 'use --force-with-lease',
  worked: 3,
  failed: 1,
  tasksSeen: 4,
  lastUsed: '',
  state: 'active',
  pinned: false,
  paused: false,
  version: 2,
  provenance: {
    taskCount: 4,
    firstSeen: '2025-01-01T00:00:00.000Z',
    lastSeen: '2025-01-02T00:00:00.000Z',
    cleanEvidence: true,
    taintOnly: false,
  },
};
const lessonJson = {
  id: LESSON,
  group: { kind: 'program', name: 'git' },
  template: 'use --force-with-lease',
  worked: 3,
  failed: 1,
  tasks_seen: 4,
  last_used: null,
  state: 'active',
  pinned: false,
  paused: false,
  version: 2,
  provenance: {
    task_count: 4,
    first_seen: '2025-01-01T00:00:00.000Z',
    last_seen: '2025-01-02T00:00:00.000Z',
    clean_evidence: true,
    taint_only: false,
  },
};

function start(withBrain: boolean): Promise<HttpServer> {
  const deps: RoutesDeps & { brainAdmin?: Client<typeof BrainAdmin> } = {
    verifier: stubVerifier,
    userDirectory: stubDirectory({ a: USER }, USER),
    agents,
    pool: {} as pg.Pool,
    webOrigin: 'https://app.example',
    ...(withBrain ? { brainAdmin } : {}),
  };
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes(deps),
  });
}

let server: HttpServer;
let off: HttpServer;

async function call(
  method: string,
  path: string,
  body?: unknown,
  s: HttpServer = server,
): Promise<[number, unknown]> {
  const res = await fetch(`http://127.0.0.1:${s.port}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return [res.status, text === '' ? undefined : (JSON.parse(text) as unknown)];
}

const json = (s: object) => toStatsJson(s as unknown as StatsResponse);
const reject = (code: Code): Promise<never> => Promise.reject(new ConnectError('x', code));

beforeAll(async () => {
  [server, off] = await Promise.all([start(true), start(false)]);
});
afterAll(async () => {
  await Promise.all([server.close(), off.close()]);
});
beforeEach(() => {
  for (const fn of [getAgent, ...Object.values(rpc)]) fn.mockReset();
  getAgent.mockResolvedValue({});
});

describe('brain routes proxy to BrainAdmin as the caller', () => {
  it('lists lessons with group_by and include_archived, defaulting to tool', async () => {
    rpc.listLessons?.mockResolvedValue({
      groups: [
        { group: lessonRpc.group, lessonCount: 1, worked: 3, failed: 1, paused: false },
        {
          group: { kind: GroupKind.PROGRAM, name: 'nightly' },
          lessonCount: 0,
          worked: 0,
          failed: 0,
          paused: true,
        },
      ],
      lessons: [lessonRpc],
    });
    const [status, body] = await call(
      'GET',
      '/v1/me/brain/lessons?group_by=program&include_archived=true',
    );
    expect([status, body]).toEqual([
      200,
      {
        groups: [
          {
            group: { kind: 'program', name: 'git' },
            lesson_count: 1,
            worked: 3,
            failed: 1,
            paused: false,
          },
          {
            group: { kind: 'program', name: 'nightly' },
            lesson_count: 0,
            worked: 0,
            failed: 0,
            paused: true,
          },
        ],
        lessons: [lessonJson],
      },
    ]);
    expect(rpc.listLessons).toHaveBeenCalledWith({
      userId: USER,
      groupBy: GroupKind.PROGRAM,
      includeArchived: true,
    });
    // defaults to tool grouping without archived lessons
    rpc.listLessons?.mockResolvedValue({ groups: [], lessons: [] });
    await call('GET', '/v1/me/brain/lessons');
    expect(rpc.listLessons).toHaveBeenCalledWith({
      userId: USER,
      groupBy: GroupKind.TOOL,
      includeArchived: false,
    });
  });

  it('gets, pins, edits and deletes one lesson', async () => {
    rpc.getLesson?.mockResolvedValue({ lesson: lessonRpc, taskIds: ['t1'] });
    rpc.pinLesson?.mockResolvedValue(lessonRpc);
    rpc.updateLesson?.mockResolvedValue({ ...lessonRpc, paused: true });
    rpc.deleteLesson?.mockResolvedValue({});
    const path = `/v1/me/brain/lessons/${LESSON}`;
    expect(await call('GET', path)).toEqual([200, { lesson: lessonJson, task_ids: ['t1'] }]);
    expect(await call('POST', `${path}/pin`)).toEqual([200, lessonJson]);
    expect(await call('POST', `${path}/pin`, { pinned: false })).toEqual([200, lessonJson]);
    expect(await call('PATCH', path, { user_text: 'mine', expected_version: 2 })).toEqual([
      200,
      { ...lessonJson, paused: true },
    ]);
    expect(await call('DELETE', path)).toEqual([204, undefined]);
    const lessonId = LESSON;
    expect(rpc.getLesson).toHaveBeenCalledWith({ userId: USER, lessonId });
    expect(rpc.pinLesson?.mock.calls.map(([r]) => r)).toEqual([
      { userId: USER, lessonId, pinned: true },
      { userId: USER, lessonId, pinned: false },
    ]);
    expect(rpc.updateLesson).toHaveBeenCalledWith({
      userId: USER,
      lessonId,
      expectedVersion: 2,
      userText: 'mine',
    });
    expect(rpc.deleteLesson).toHaveBeenCalledWith({ userId: USER, lessonId });
  });

  it('pauses and deletes a group, decoding the name, and answers the paused state', async () => {
    rpc.pauseGroup
      ?.mockResolvedValueOnce({ paused: true })
      .mockResolvedValueOnce({ paused: false });
    rpc.deleteGroup?.mockResolvedValue({ paused: false });
    const pause = `/v1/me/brain/groups/tool/${encodeURIComponent('my tool/x')}/pause`;
    expect(await call('POST', pause)).toEqual([200, { paused: true }]);
    expect(await call('POST', pause)).toEqual([200, { paused: false }]);
    const del = '/v1/me/brain/groups/program/git/delete';
    expect(await call('POST', del)).toEqual([200, { paused: false }]);
    expect(rpc.pauseGroup).toHaveBeenCalledWith({
      userId: USER,
      kind: GroupKind.TOOL,
      name: 'my tool/x',
    });
    expect(rpc.deleteGroup).toHaveBeenCalledWith({
      userId: USER,
      kind: GroupKind.PROGRAM,
      name: 'git',
    });
  });

  it('reads and sets the user mode (default off) and the mode of an owned agent', async () => {
    rpc.getModes?.mockResolvedValue({ settings: [] });
    rpc.setMode?.mockResolvedValue({});
    const path = '/v1/me/brain/mode';
    expect(await call('GET', path)).toEqual([200, { agent_id: null, mode: 'off' }]);
    expect(await call('PUT', path, { mode: 'shadow' })).toEqual([
      200,
      { agent_id: null, mode: 'shadow' },
    ]);
    expect(rpc.getModes).toHaveBeenCalledWith({ userId: USER });
    expect(rpc.setMode).toHaveBeenCalledWith({ userId: USER, mode: BrainMode.SHADOW });
    // reads and sets the mode of an owned agent, 404 for any other
    rpc.getModes?.mockResolvedValue({
      settings: [{ mode: BrainMode.SHADOW }, { agentId: AGENT, mode: BrainMode.ON }],
    });
    const agentPath = `/v1/agents/${AGENT}/brain/mode`;
    expect(await call('GET', agentPath)).toEqual([200, { agent_id: AGENT, mode: 'on' }]);
    expect(await call('PUT', agentPath, { mode: 'off' })).toEqual([
      200,
      { agent_id: AGENT, mode: 'off' },
    ]);
    expect(getAgent).toHaveBeenCalledWith({ userId: USER, agentId: AGENT });
    expect(rpc.setMode).toHaveBeenCalledWith({ userId: USER, agentId: AGENT, mode: BrainMode.OFF });
    // answers 404 for an agent the caller does not own and never calls BrainAdmin
    rpc.getModes?.mockClear();
    getAgent.mockImplementation(() => reject(Code.NotFound));
    expect((await call('GET', agentPath))[0]).toBe(404);
    expect(rpc.getModes).not.toHaveBeenCalled();
  });

  it('starts over and reads stats', async () => {
    rpc.startOver?.mockResolvedValue({});
    rpc.stats?.mockResolvedValue({
      lessonsByState: states,
      shadowWouldHaveServed: 6,
      recoveriesScored: 4,
      matchedOwnRecovery: 2,
      matchedOwnRecoveryRate: 0.5,
    });
    const body = { confirm_clear_deleted: true };
    expect(await call('POST', '/v1/me/brain/start-over', body)).toEqual([204, undefined]);
    expect(rpc.startOver).toHaveBeenCalledWith({ userId: USER, confirmClearDeleted: true });
    expect(await call('GET', '/v1/me/brain/stats')).toEqual([
      200,
      {
        lessons_by_state: states,
        shadow_would_have_served: 6,
        recoveries_scored: 4,
        matched_own_recovery: 2,
        matched_own_recovery_rate: 0.5,
      },
    ]);
    expect(rpc.stats).toHaveBeenCalledWith({ userId: USER });
  });

  it('maps bigint impact counters and health to snake_case numbers, keeping zero', () => {
    const health = { withLessonTasks: 8n, withLessonBad: 1n, withoutLessonTasks: 20n };
    const s = { failuresAvoided: 7n, timeSavedMs: 90_000n, lessonTasks: 12n };
    expect(json({ ...s, health: { ...health, withoutLessonBad: 6n } })).toMatchObject({
      failures_avoided: 7,
      time_saved_ms: 90_000,
      lesson_tasks: 12,
      health: {
        with_lesson_tasks: 8,
        with_lesson_bad: 1,
        without_lesson_tasks: 20,
        without_lesson_bad: 6,
      },
    });
    expect(json({ failuresAvoided: 0n })).toHaveProperty('failures_avoided', 0);
    // omits every impact key when the server did not send them

    for (const key of ['failures_avoided', 'time_saved_ms', 'lesson_tasks', 'health']) {
      expect(json({})).not.toHaveProperty(key);
    }
  });
});

describe('brain route errors', () => {
  it('answers 503 on every route without a BrainAdmin client', async () => {
    const calls: [string, string, unknown?][] = [
      ['GET', '/v1/me/brain/lessons'],
      ['GET', `/v1/me/brain/lessons/${LESSON}`],
      ['POST', `/v1/me/brain/lessons/${LESSON}/pin`],
      ['PATCH', `/v1/me/brain/lessons/${LESSON}`, { user_text: 'x', expected_version: 1 }],
      ['DELETE', `/v1/me/brain/lessons/${LESSON}`],
      ['POST', '/v1/me/brain/groups/tool/git/pause'],
      ['POST', '/v1/me/brain/groups/tool/git/delete'],
      ['GET', '/v1/me/brain/mode'],
      ['PUT', '/v1/me/brain/mode', { mode: 'on' }],
      ['GET', `/v1/agents/${AGENT}/brain/mode`],
      ['PUT', `/v1/agents/${AGENT}/brain/mode`, { mode: 'on' }],
      ['POST', '/v1/me/brain/start-over', { confirm_clear_deleted: false }],
      ['GET', '/v1/me/brain/stats'],
    ];
    for (const [method, path, body] of calls) {
      const [status, res] = await call(method, path, body, off);
      expect([method, path, status, res]).toEqual([
        method,
        path,
        503,
        { code: 'brain_unavailable', message: 'brain unavailable' },
      ]);
    }
  });

  it('maps NotFound to 404, Aborted to 409 but FailedPrecondition to the upstream error', async () => {
    const path = `/v1/me/brain/lessons/${LESSON}`;
    rpc.getLesson?.mockImplementation(() => reject(Code.NotFound));
    expect(await call('GET', path)).toEqual([404, { code: 'not_found', message: 'not found' }]);
    const edit = { user_text: 'x', expected_version: 1 };
    rpc.updateLesson?.mockImplementation(() => reject(Code.Aborted));
    expect(await call('PATCH', path, edit)).toEqual([
      409,
      { code: 'version_conflict', message: 'the lesson changed; reload it' },
    ]);
    rpc.updateLesson?.mockImplementation(() => reject(Code.FailedPrecondition));
    expect(await call('PATCH', path, edit)).toEqual([
      502,
      { code: 'brain_unavailable', message: 'brain unavailable' },
    ]);
    // maps InvalidArgument to 400 and other failures to 502 / 503
    for (const [code, want] of [
      [Code.InvalidArgument, 400],
      [Code.Unavailable, 503],
      [Code.PermissionDenied, 502],
    ] as const) {
      rpc.stats?.mockImplementation(() => reject(code));
      expect((await call('GET', '/v1/me/brain/stats'))[0]).toBe(want);
    }
  });

  it('answers 400 for bad bodies, queries and ids without calling BrainAdmin', async () => {
    const lesson = `/v1/me/brain/lessons/${LESSON}`;
    const bad: [string, string, unknown?][] = [
      ['PATCH', lesson, { user_text: 'x' }],
      ['PATCH', lesson, { user_text: '   ', expected_version: 1 }],
      ['PATCH', lesson, { user_text: 'x', expected_version: 1, userId: 'other' }],
      ['PATCH', lesson, '{not json'],
      ['POST', `${lesson}/pin`, { pinned: 'yes' }],
      ['PUT', '/v1/me/brain/mode', { mode: 'loud' }],
      ['POST', '/v1/me/brain/start-over', {}],
      ['GET', '/v1/me/brain/lessons?group_by=nope'],
      ['GET', '/v1/me/brain/lessons?include_archived=maybe'],
      ['POST', '/v1/me/brain/groups/tool/%E0%A4%A/pause'],
      ['GET', '/v1/agents/not-a-ulid/brain/mode'],
    ];
    for (const [method, path, body] of bad) {
      expect([method, path, (await call(method, path, body))[0]]).toEqual([method, path, 400]);
    }
    for (const fn of Object.values(rpc)) expect(fn).not.toHaveBeenCalled();
  });

  it('builds the brainAdmin client only with a memory-engine URL', () => {
    expect(buildClients({ registry: 'http://r' }).brainAdmin).toBeUndefined();
    expect(
      buildClients({ registry: 'http://r', memoryEngineUrl: 'http://me' }).brainAdmin,
    ).toBeDefined();
  });
});
