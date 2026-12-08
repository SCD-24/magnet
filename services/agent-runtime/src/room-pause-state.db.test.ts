import { withUserContext } from '@magnet/db';
import {
  EVENT_TYPES,
  KEEP_AWAKE_CHECK_DUE_EVENT,
  PROGRAMS_RESTORED_EVENT,
  WAKE_FIRED_EVENT,
} from '@magnet/runtime-contracts';
import type { MessageReceivedPayload } from '@magnet/runtime-contracts';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { monotonicFactory } from 'ulid';
import { wakeAgent } from './agent-wake.js';
import type { ChannelTaskInput } from './delivery-types.js';
import { handleKeepAwakeCheck } from './keep-awake-check-subscriber.js';
import { handleProgramsRestored } from './programs-restored-subscriber.js';
import { handlePauseResumed } from './room-pause-resume.js';
import { SELECT_ACTIVE_PAUSE } from './room-pause-state.js';
import { createTask, insertDelegatedTask } from './routing.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { handleWakeFired } from './wake-fired-subscriber.js';

/** Ids that sort in creation order even within one millisecond: replay is oldest first by id. */
const ulid = monotonicFactory();

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

type Start = (n: string, o: { args: [ChannelTaskInput] }) => Promise<void>;

/**
 * A user pause of a room (room.paused with no room.pause_resumed) holds every wake into the room
 * at the task insert: room.wake_held, no task. Its resume replays each held source event once.
 */
describe.skipIf(!DATABASE_URL)('room pause: held wakes and their replay (postgres)', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userId, agentId, senderId] = [ulid(), ulid(), ulid()];
  let previousTaskId = '';

  const depsOf = (start: Start = () => Promise.resolve(), pool: pg.Pool = runtime) =>
    ({
      pool,
      agents: {
        getAgent: vi.fn(() => Promise.resolve({ id: agentId, definitionVersion: '1' })),
        resolveHandle: vi.fn(),
        getDefaultAgent: vi.fn(),
      },
      temporal: { workflow: { start: vi.fn(start) } },
      logger: { ...createLogger('test', 'silent'), warn: vi.fn(), info: vi.fn() },
      newId: ulid,
    }) as unknown as RoutingDeps;

  const insertEvent = (type: string, body: object, src: [string, string], id = ulid()) =>
    withUserContext(admin, userId, async (c) => {
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, $2, $3, now(), $4, $5, $6)`,
        [id, type, JSON.stringify(body), userId, ...src],
      );
      return { id, user_id: userId, payload: body, type } as EventRow & { type: string };
    });

  /** A room with a user pause in force; returns the room and the pause id. */
  const pausedRoom = async (room = ulid()) => {
    const pause = ulid();
    const body = { roomId: room, threadId: room, correlationId: pause, source: 'user' };
    await insertEvent(EVENT_TYPES.roomPaused, body, ['platform-api', 'user'], pause);
    return { room, pause };
  };

  const resumeOf = (room: string, pause: string) => {
    const body = { roomId: room, threadId: room, correlationId: pause };
    const payload = { ...body, resumedAgentIds: [agentId], skippedAgentIds: [] };
    return insertEvent(EVENT_TYPES.roomPauseResumed, payload, ['platform-api', 'user']);
  };

  const heldOf = (pause: string) =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query<{ payload: Record<string, string> }>(
        `SELECT payload FROM event_log.event WHERE type = 'room.wake_held' AND payload->>'pauseId' = $1
         ORDER BY payload->>'sourceEventId'`,
        [pause],
      );
      return r.rows.map((row) => row.payload);
    });

  const tasksOf = (eventId: string) =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query('SELECT id FROM runtime.task WHERE source_event_id = $1', [eventId]);
      return r.rows.length;
    });

  /** A previous task in `room` whose task.created names it: the thread the computer events wake into. */
  const previousTaskIn = async (room: string, owner = agentId): Promise<string> => {
    const row = { id: ulid(), user_id: userId, payload: {} };
    const payload = {
      threadId: room,
      text: 'hi',
      mentions: [],
    } as unknown as MessageReceivedPayload;
    await createTask(depsOf(), row, payload, owner);
    return withUserContext(runtime, userId, async (c) => {
      const r = await c.query<{ id: string }>(
        'SELECT id FROM runtime.task WHERE source_event_id = $1',
        [row.id],
      );
      return r.rows[0]?.id ?? '';
    });
  };

  const computerEvents = (taskId: string) => ({
    keepAwake: [
      KEEP_AWAKE_CHECK_DUE_EVENT,
      { vm_id: ulid(), agent_id: agentId, name: 'sync', task_id: taskId, check_at: 1_800_000_000 },
    ] as const,
    wakeFired: [
      WAKE_FIRED_EVENT,
      { wakeId: ulid(), vmId: ulid(), agentId, taskId, kind: 'timer', reason: 'condition' },
    ] as const,
    restored: [
      PROGRAMS_RESTORED_EVENT,
      { vm_id: ulid(), agent_id: agentId, restored: ['a'], failed: [], previous_task_id: taskId },
    ] as const,
  });

  let room = '';
  beforeAll(async () => {
    room = ulid();
    previousTaskId = await previousTaskIn(room);
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  it(
    'holds each wake source once while paused and creates no task',
    async () => {
      const { pause } = await pausedRoom(room);
      const ev = computerEvents(previousTaskId);
      const keep = await insertEvent(...ev.keepAwake, ['computer-runtime', 'system']);
      const fired = await insertEvent(
        ev.wakeFired[0],
        { ...ev.wakeFired[1], firedAt: 1, note: 'n' },
        ['computer-runtime', 'system'],
      );
      const restored = await insertEvent(...ev.restored, ['computer-runtime', 'system']);
      const message = { id: ulid(), user_id: userId, payload: {} };
      const user = { threadId: room, text: 'side?', mentions: [], side: true };
      const deps = depsOf();
      for (let i = 0; i < 2; i += 1) {
        await handleKeepAwakeCheck(deps, keep);
        await handleWakeFired(deps, fired);
        await handleProgramsRestored(deps, restored);
        await createTask(deps, message, user as unknown as MessageReceivedPayload, agentId, ulid());
      }
      const sources = [keep.id, fired.id, restored.id, message.id];
      for (const id of sources) expect(await tasksOf(id)).toBe(0);
      const held = await heldOf(pause);
      expect(held).toEqual(
        [...sources]
          .sort()
          .map((sourceEventId) => ({ roomId: room, pauseId: pause, sourceEventId, agentId })),
      );
      expect(deps.temporal.workflow.start).not.toHaveBeenCalled();
      // Resume, so the later tests start from an open room: the logged sources are replayed.
      await handlePauseResumed(deps, await resumeOf(room, pause));
      for (const id of [keep.id, fired.id, restored.id]) expect(await tasksOf(id)).toBe(1);
    },
    TIMEOUT_MS,
  );

  it(
    'holds an agent wake before the gate runs, and never charges its budget',
    async () => {
      const { pause } = await pausedRoom(room);
      const row = { id: ulid(), user_id: userId, payload: {} };
      const admit = vi.fn(() => Promise.resolve(true));
      const wake = {
        ...{
          via: 'work_item' as const,
          row,
          senderAgentId: senderId,
          senderTaskId: previousTaskId,
        },
        ...{ recipientAgentId: agentId, hop: 0, correlationId: null, threadId: room, text: 'x' },
        ...{ taint: [], admit },
      };
      await wakeAgent(depsOf(), wake);
      expect(await tasksOf(row.id)).toBe(0);
      expect(admit).not.toHaveBeenCalled();
      expect((await heldOf(pause)).map((h) => h['sourceEventId'])).toEqual([row.id]);
      await handlePauseResumed(depsOf(), await resumeOf(room, pause));
    },
    TIMEOUT_MS,
  );

  it(
    'lets a replay of an existing task through, and never holds a delegated child',
    async () => {
      const message = { id: ulid(), user_id: userId, payload: {} };
      const user = {
        threadId: room,
        text: 'hi',
        mentions: [],
      } as unknown as MessageReceivedPayload;
      await createTask(depsOf(), message, user, agentId);
      const { pause } = await pausedRoom(room);
      const start = vi.fn<Start>(() => Promise.resolve());
      await createTask(depsOf(start), message, user, agentId);
      expect(start).toHaveBeenCalledTimes(1);
      const child = await withUserContext(runtime, userId, (c) =>
        insertDelegatedTask(
          c,
          { newId: ulid },
          {
            ...{ row: { id: ulid(), user_id: userId, payload: {} }, agentId, goal: 'g' },
            ...{ requestedBy: `agent:${agentId}`, hop: 1, correlationId: ulid() },
            ...{ parentTaskId: previousTaskId, delegationDepth: 1, definitionVersion: 1 },
            input: { threadId: room },
          },
        ),
      );
      expect(child?.inserted).toBe(true);
      expect(await heldOf(pause)).toEqual([]);
      await handlePauseResumed(depsOf(), await resumeOf(room, pause));
    },
    TIMEOUT_MS,
  );

  it(
    'replays held sources once each, oldest first; a second resume wakes nothing more',
    async () => {
      const r = ulid();
      const taskId = await previousTaskIn(r);
      const { pause } = await pausedRoom(r);
      const ev = computerEvents(taskId);
      const fired = { ...ev.wakeFired[1], firedAt: 1, note: 'n' };
      const sys: [string, string] = ['computer-runtime', 'system'];
      const first = await insertEvent(...ev.restored, sys);
      const second = await insertEvent(ev.wakeFired[0], fired, sys);
      const third = await insertEvent(...ev.keepAwake, sys);
      await handleKeepAwakeCheck(depsOf(), third);
      await handleProgramsRestored(depsOf(), first);
      await handleWakeFired(depsOf(), second);
      const order: string[] = [];
      const start: Start = (_n, o) => {
        order.push(o.args[0].sourceEventId);
        return Promise.resolve();
      };
      const resume = await resumeOf(r, pause);
      await handlePauseResumed(depsOf(start), resume);
      expect(order).toEqual([first.id, second.id, third.id]);
      await handlePauseResumed(depsOf(), resume);
      for (const s of [first, second, third]) expect(await tasksOf(s.id)).toBe(1);
    },
    TIMEOUT_MS,
  );

  it(
    'skips a held wake whose agent lost its active version, alerted, and replays the rest in order',
    async () => {
      const [r, lost] = [ulid(), ulid()];
      const [kept, gone] = [await previousTaskIn(r), await previousTaskIn(r, lost)];
      const { pause } = await pausedRoom(r);
      const check = { name: 'sync', check_at: 1_800_000_000 };
      const keepAwake = (owner: string, taskId: string) =>
        insertEvent(
          KEEP_AWAKE_CHECK_DUE_EVENT,
          { ...check, vm_id: ulid(), agent_id: owner, task_id: taskId },
          ['computer-runtime', 'system'],
        );
      const sources = [
        await keepAwake(agentId, kept),
        await keepAwake(lost, gone),
        await keepAwake(agentId, kept),
      ];
      for (const s of sources) await handleKeepAwakeCheck(depsOf(), s);
      expect(await heldOf(pause)).toHaveLength(3);
      const order: string[] = [];
      const start: Start = (_n, o) => {
        order.push(o.args[0].sourceEventId);
        return Promise.resolve();
      };
      // The agent was deactivated while the room was paused: no active version any more.
      const getAgent = vi.fn((q: { agentId: string }) =>
        Promise.resolve({ id: q.agentId, definitionVersion: q.agentId === lost ? '' : '1' }),
      );
      const alerts = { record: vi.fn() };
      const deps = (s?: Start) =>
        ({ ...depsOf(s), agents: { ...depsOf().agents, getAgent }, alerts }) as RoutingDeps;
      const resume = await resumeOf(r, pause);
      await handlePauseResumed(deps(start), resume);
      await handlePauseResumed(deps(), resume);
      expect(order).toEqual([sources[0]?.id, sources[2]?.id]);
      expect(await Promise.all(sources.map((s) => tasksOf(s.id)))).toEqual([1, 0, 1]);
      expect(alerts.record).toHaveBeenCalledWith(
        'agent_wake.event_abandoned',
        expect.objectContaining({
          ...{ code: 'missing_active_version', eventId: sources[1]?.id },
          ...{ agentId: lost, threadId: r, userId },
        }),
      );
    },
    TIMEOUT_MS,
  );

  it(
    'a pause that starts before the replay holds the source again until its own resume',
    async () => {
      const r = ulid();
      const taskId = await previousTaskIn(r);
      const p1 = await pausedRoom(r);
      const keep = await insertEvent(...computerEvents(taskId).keepAwake, [
        'computer-runtime',
        'system',
      ]);
      await handleKeepAwakeCheck(depsOf(), keep);
      const resume1 = await resumeOf(r, p1.pause);
      const p2 = await pausedRoom(r);
      await handlePauseResumed(depsOf(), resume1);
      expect(await tasksOf(keep.id)).toBe(0);
      expect((await heldOf(p2.pause)).map((h) => h['sourceEventId'])).toEqual([keep.id]);
      await handlePauseResumed(depsOf(), await resumeOf(r, p2.pause));
      expect(await tasksOf(keep.id)).toBe(1);
    },
    TIMEOUT_MS,
  );

  it(
    'a failed pause read holds nothing, creates no task, warns and throws for a retry',
    async () => {
      const r = ulid();
      const taskId = await previousTaskIn(r);
      await pausedRoom(r);
      const keep = await insertEvent(...computerEvents(taskId).keepAwake, [
        'computer-runtime',
        'system',
      ]);
      const failing = new pg.Pool({ connectionString: DATABASE_URL });
      failing.on('connect', (c) => {
        void c.query('SET ROLE runtime_service');
        const query = c.query.bind(c) as (text: unknown, params?: unknown) => Promise<unknown>;
        (c as unknown as { query: typeof query }).query = (text, params) =>
          text === SELECT_ACTIVE_PAUSE
            ? Promise.reject(new Error('read failed'))
            : query(text, params);
      });
      const deps = depsOf(undefined, failing);
      await expect(handleKeepAwakeCheck(deps, keep)).rejects.toThrow('read failed');
      await failing.end();
      expect(await tasksOf(keep.id)).toBe(0);
      const held = await withUserContext(runtime, userId, (c) =>
        c.query(
          `SELECT 1 FROM event_log.event WHERE type = 'room.wake_held' AND payload->>'sourceEventId' = $1`,
          [keep.id],
        ),
      );
      expect(held.rows).toEqual([]);
      expect(deps.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'room.pause_read_failed', sourceEventId: keep.id }),
        expect.any(String),
      );
    },
    TIMEOUT_MS,
  );
});
