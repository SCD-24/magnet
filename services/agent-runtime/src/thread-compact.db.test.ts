import { withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import pg from 'pg';
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EventRow, RoutingDeps } from './routing.js';
import { threadCompactActivities } from './thread-compact-record.js';
import { handleThreadCompactRequested } from './thread-compact-subscriber.js';
import { compactTarget } from './thread-compact-target.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const ulid = monotonicFactory();

describe.skipIf(!DATABASE_URL)('thread compaction against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userId, otherUser] = [ulid(), ulid()];
  const [lead, member, outsider, solo, otherAgent] = [ulid(), ulid(), ulid(), ulid(), ulid()];
  const [roomId, leaderless, threadId, otherThread] = [ulid(), ulid(), ulid(), ulid()];
  const acts = threadCompactActivities({ pool: runtime, newId: ulid });

  const asUser = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>) =>
    withUserContext(admin, user, fn);

  const seedTask = (user: string, agent: string, thread: string, status = 'done') =>
    asUser(user, async (c) => {
      const id = ulid();
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, goal, status, workflow_id, user_id, mode,
           delegation_depth, requested_by, hop)
         VALUES ($1, $2, 'g', $3, $4, $5, 'normal', 0, 'user', 0)`,
        [id, agent, status, `wf-${id}`, user],
      );
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id,
           source, trust) VALUES ($1, $2, $3, 'task.created', $4, now(), $5, 'test', 'system')`,
        [
          ulid(),
          agent,
          id,
          JSON.stringify({ taskId: id, ownerAgentId: agent, threadId: thread }),
          user,
        ],
      );
      return id;
    });

  const seedRoom = (c: pg.PoolClient, id: string, leadId: string | null, members: string[]) =>
    c
      .query(
        'INSERT INTO runtime.room (id, user_id, title, lead_agent_id) VALUES ($1, $2, $3, $4)',
        [id, userId, 'Team', leadId],
      )
      .then(async () => {
        for (const m of members) {
          await c.query(
            `INSERT INTO runtime.room_member (room_id, user_id, agent_id, joined_at)
              VALUES ($1, $2, $3, clock_timestamp())`,
            [id, userId, m],
          );
        }
      });

  beforeAll(async () => {
    for (const [user, agents] of [
      [userId, [lead, member, outsider, solo]],
      [otherUser, [otherAgent]],
    ] as const) {
      await asUser(user, async (c) => {
        await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          user,
          `c-${user}`,
        ]);
        for (const id of agents) {
          await c.query(
            `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
            [id, user],
          );
        }
      });
    }
    await asUser(userId, async (c) => {
      await seedRoom(c, roomId, lead, [member, lead]);
      await seedRoom(c, leaderless, null, [member, lead]);
    });
    await seedTask(userId, solo, threadId);
    await seedTask(otherUser, otherAgent, otherThread);
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const target = (user: string, thread: string, agentId?: string) =>
    withUserContext(runtime, user, (c) =>
      compactTarget(c, { userId: user, threadId: thread, agentId }),
    );

  it(
    'picks the named member, else the lead, else the first member; refuses a non-member',
    async () => {
      expect(await target(userId, roomId)).toEqual({ agentId: lead, room: true });
      expect(await target(userId, roomId, member)).toEqual({ agentId: member, room: true });
      expect(await target(userId, leaderless)).toEqual({ agentId: member, room: true });
      expect(await target(userId, roomId, outsider)).toBeNull();
      expect(await target(userId, roomId, otherAgent)).toBeNull();
    },
    TIMEOUT_MS,
  );

  it(
    "takes a 1:1 thread's agent and refuses another agent or another user's thread",
    async () => {
      expect(await target(userId, threadId)).toEqual({ agentId: solo, room: false });
      expect(await target(userId, threadId, solo)).toEqual({ agentId: solo, room: false });
      expect(await target(userId, threadId, lead)).toBeNull();
      expect(await target(userId, otherThread)).toBeNull();
      expect(await target(userId, otherThread, otherAgent)).toBeNull();
      expect(await target(userId, ulid())).toBeNull();
    },
    TIMEOUT_MS,
  );

  function deps(start: (name: string, o: unknown) => Promise<unknown>) {
    const startMock = vi.fn(start);
    const noop = (): void => undefined;
    const logger = { info: vi.fn(), warn: vi.fn(), error: noop } as unknown as Logger;
    const d = { pool: runtime, logger, temporal: { workflow: { start: startMock } } };
    return { d: d as unknown as RoutingDeps, startMock, logger };
  }
  const row = (payload: object): EventRow => ({ id: ulid(), user_id: userId, payload }) as EventRow;

  it(
    'starts compact:<threadId> for an allowed request; a duplicate start is a no-op',
    async () => {
      const ok = deps(() => Promise.resolve({}));
      expect(await handleThreadCompactRequested(ok.d, row({ threadId: roomId }))).toBe(true);
      expect(ok.startMock).toHaveBeenCalledWith('compactThread', {
        taskQueue: 'agent-runtime',
        workflowId: `compact:${roomId}`,
        args: [{ userId, threadId: roomId, agentId: lead, room: true }],
      });
      const dup = deps(() =>
        Promise.reject(new WorkflowExecutionAlreadyStartedError('dup', 'w', 'compactThread')),
      );
      expect(await handleThreadCompactRequested(dup.d, row({ threadId: threadId }))).toBe(true);
      const down = deps(() => Promise.reject(new Error('temporal down')));
      await expect(handleThreadCompactRequested(down.d, row({ threadId }))).rejects.toThrow();
    },
    TIMEOUT_MS,
  );

  it(
    'starts nothing for a refused or invalid request',
    async () => {
      const r = deps(() => Promise.resolve({}));
      await handleThreadCompactRequested(r.d, row({ threadId: otherThread }));
      await handleThreadCompactRequested(r.d, row({ threadId: roomId, agentId: outsider }));
      await handleThreadCompactRequested(r.d, row({ threadId: 'not-a-ulid' }));
      expect(r.startMock).not.toHaveBeenCalled();
    },
    TIMEOUT_MS,
  );

  it(
    'tells a thread with a running task from one without',
    async () => {
      const thread = ulid();
      await seedTask(userId, solo, thread, 'done');
      expect(await acts.threadHasRunningTask({ userId, threadId: thread })).toBe(false);
      await seedTask(userId, solo, thread, 'running');
      expect(await acts.threadHasRunningTask({ userId, threadId: thread })).toBe(true);
      expect(await acts.threadHasRunningTask({ userId: otherUser, threadId: thread })).toBe(false);
    },
    TIMEOUT_MS,
  );

  const stateOf = (thread: string) =>
    asUser(userId, async (c) => {
      const s = await c.query<{
        agent_id: string | null;
        summary: string;
        until: string;
        version: number;
        goal: string | null;
        summary_taint: string[] | null;
      }>(
        `SELECT agent_id, summary, to_char(summary_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS until,
           version, goal, summary_taint FROM runtime.thread_state WHERE thread_id = $1`,
        [thread],
      );
      const e = await c.query<{ payload: object }>(
        `SELECT payload FROM event_log.event WHERE type = 'thread.compacted'
           AND payload->>'threadId' = $1 ORDER BY id`,
        [thread],
      );
      return { state: s.rows[0], events: e.rows.map((r) => r.payload) };
    });

  const record = (
    thread: string,
    summary: string,
    summaryUntil: string,
    room = false,
    taint?: string[],
  ) =>
    acts.recordThreadSummary({
      ...{ userId, threadId: thread, agentId: room ? lead : solo, room },
      ...{ summary, summaryUntil, turnCount: 3, ...(taint === undefined ? {} : { taint }) },
    });

  it(
    'writes the summary and thread.compacted once, never moving summary_until back',
    async () => {
      const thread = ulid();
      const [t1, t0, t2] = [
        '2026-01-02T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
        '2026-01-03T00:00:00.000Z',
      ];
      expect(await record(thread, 'first', t1)).toEqual({ recorded: true });
      expect(await record(thread, 'retry', t1)).toEqual({ recorded: false });
      expect(await record(thread, 'older', t0)).toEqual({ recorded: false });
      expect(await record(thread, '  ', t2)).toEqual({ recorded: false });
      const once = await stateOf(thread);
      expect(once.state).toMatchObject({ agent_id: solo, summary: 'first', until: t1, version: 1 });
      expect(once.events).toEqual([
        { threadId: thread, summaryUntil: t1, turnCount: 3, tainted: true },
      ]);
      expect(await record(thread, 'second', t2)).toEqual({ recorded: true });
      const twice = await stateOf(thread);
      expect(twice.state).toMatchObject({ summary: 'second', until: t2, version: 2 });
      expect(twice.events).toHaveLength(2);
    },
    TIMEOUT_MS,
  );

  it(
    'stores the labels with the summary: none sent is NULL, [] stays [], a later write replaces them',
    async () => {
      const thread = ulid();
      const [t1, t2, t3] = [
        '2026-01-02T00:00:00.000Z',
        '2026-01-03T00:00:00.000Z',
        '2026-01-04T00:00:00.000Z',
      ];
      const flags = async () =>
        (await stateOf(thread)).events.map((e) => (e as { tainted?: boolean }).tainted);
      expect(await record(thread, 'old worker', t1)).toEqual({ recorded: true });
      expect((await stateOf(thread)).state?.summary_taint).toBeNull();
      expect(await flags()).toEqual([true]);
      expect(await record(thread, 'clean', t2, false, [])).toEqual({ recorded: true });
      expect((await stateOf(thread)).state?.summary_taint).toEqual([]);
      expect(await flags()).toEqual([true, false]);
      expect(await record(thread, 'web', t3, false, ['web'])).toEqual({ recorded: true });
      expect((await stateOf(thread)).state?.summary_taint).toEqual(['web']);
      expect(await flags()).toEqual([true, false, true]);
      expect(await record(thread, 'stale', t2, false, [])).toEqual({ recorded: false });
      expect((await stateOf(thread)).state?.summary_taint).toEqual(['web']);
    },
    TIMEOUT_MS,
  );

  it(
    "never overwrites or exposes another user's labels",
    async () => {
      const thread = ulid();
      await asUser(otherUser, (c) =>
        c.query(
          `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id, summary_taint)
           VALUES ($1, $2, $3, ARRAY['web'])`,
          [thread, otherUser, otherAgent],
        ),
      );
      expect(await record(thread, 'mine', '2026-01-02T00:00:00.000Z', false, [])).toEqual({
        recorded: true,
      });
      const theirs = await asUser(otherUser, (c) =>
        c.query('SELECT summary_taint FROM runtime.thread_state WHERE thread_id = $1', [thread]),
      );
      expect(theirs.rows).toEqual([{ summary_taint: ['web'] }]);
      expect((await stateOf(thread)).state?.summary_taint).toEqual([]);
      const seen = await asUser(otherUser, (c) =>
        c.query('SELECT summary_taint FROM runtime.thread_state WHERE user_id = $1', [userId]),
      );
      expect(seen.rows).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'records the summary of a thread another user already holds a state row for (0283)',
    async () => {
      const thread = ulid();
      await asUser(otherUser, (c) =>
        c.query(
          `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id) VALUES ($1, $2, $3)`,
          [thread, otherUser, otherAgent],
        ),
      );
      const read = (): Promise<pg.QueryResult<{ summary: string | null; version: number }>> =>
        asUser(otherUser, (c) =>
          c.query(
            'SELECT summary, version FROM runtime.thread_state WHERE thread_id = $1 AND user_id = $2',
            [thread, otherUser],
          ),
        );
      const theirVersion = (await read()).rows[0]?.version;
      const t1 = '2026-01-02T00:00:00.000Z';
      expect(await record(thread, 'mine', t1)).toEqual({ recorded: true });
      expect((await stateOf(thread)).state).toMatchObject({ agent_id: solo, summary: 'mine' });
      const theirs = await read();
      expect(theirs.rows).toEqual([{ summary: null, version: theirVersion }]);
    },
    TIMEOUT_MS,
  );

  it(
    "keeps the user's fields and makes a PATCH at the old version miss",
    async () => {
      await asUser(userId, (c) =>
        c.query(
          `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id, goal) VALUES ($1, $2, NULL, 'ship it')`,
          [roomId, userId],
        ),
      );
      expect(await record(roomId, 'room talk', '2026-02-01T00:00:00.000Z', true)).toEqual({
        recorded: true,
      });
      const { state } = await stateOf(roomId);
      expect(state).toMatchObject({
        agent_id: null,
        goal: 'ship it',
        summary: 'room talk',
        version: 2,
      });
      const patched = await asUser(userId, (c) =>
        c.query(
          `UPDATE runtime.thread_state SET goal = 'x', version = version + 1
           WHERE thread_id = $1 AND version = 1`,
          [roomId],
        ),
      );
      expect(patched.rowCount).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    'writes no state row back for a room purged before its summary lands',
    async () => {
      const gone = ulid();
      await asUser(userId, async (c) => {
        await seedRoom(c, gone, lead, [lead]);
        await c.query('UPDATE runtime.room SET archived_at = now() WHERE id = $1', [gone]);
        await c.query('SELECT runtime.purge_room($1, $2)', [gone, ulid()]);
      });
      expect(await record(gone, 'late', '2026-03-01T00:00:00.000Z', true)).toEqual({
        recorded: false,
      });
      await seedTask(userId, solo, gone);
      expect(await target(userId, gone)).toBeNull();
      expect(await record(gone, 'late', '2026-03-01T00:00:00.000Z')).toEqual({ recorded: false });
      expect(await stateOf(gone)).toEqual({ state: undefined, events: [] });
    },
    TIMEOUT_MS,
  );

  it(
    'writes no state row back for a 1:1 thread whose agent is purged before its summary lands',
    async () => {
      const [gone, thread] = [ulid(), ulid()];
      await asUser(userId, async (c) => {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'archived')`,
          [gone, userId],
        );
        await c.query('SELECT registry.purge_agent($1, $2)', [gone, ulid()]);
      });
      const late = { userId, threadId: thread, agentId: gone, room: false };
      expect(
        await acts.recordThreadSummary({
          ...late,
          ...{ summary: 'late', summaryUntil: '2026-03-01T00:00:00.000Z', turnCount: 3 },
        }),
      ).toEqual({ recorded: false });
      expect(await stateOf(thread)).toEqual({ state: undefined, events: [] });
    },
    TIMEOUT_MS,
  );
});
