/**
 * The thread routes (state, patch, fork, compact, context) over real Postgres RLS, with the pool
 * as a role holding what the deployed platform-api role holds: thread state is per user, a fork's
 * cutoff keeps exactly the history turns up to the chosen message, and compaction is visible in
 * thread history.
 *
 * Needs a Postgres (`DATABASE_URL`, migrated on start); skipped cleanly without it.
 */
import { withUserContext } from '@magnet/db';
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startRoomsHarness } from './rooms-harness.js';
import type { RoomsHarness } from './rooms-harness.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_ACCEPTED = 202;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const ulid = monotonicFactory();
const EVENT_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, $6, $7, 'test', 'system')`;
const TURN_SQL = `INSERT INTO history.interaction_turn
  (id, user_id, thread_id, agent_id, role, content, task_id, created_at)
  VALUES ($1, $2, $3, $4, $5, 'x', $6, $7)`;
/** memory-engine's parent window (services/memory-engine/src/thread-turns.ts). */
const KEPT_TURNS_SQL = `SELECT task_id, role FROM history.interaction_turn
  WHERE thread_id = $1 AND date_trunc('milliseconds', created_at) <= $2 ORDER BY created_at, role`;

describe.skipIf(databaseUrl === undefined)('thread routes (requires DATABASE_URL)', () => {
  let h: RoomsHarness;

  beforeAll(async () => {
    h = await startRoomsHarness(databaseUrl ?? '');
    // Like the deployed role: SET-only on the event-insert role, nothing inherited from it.
    await h.admin.query(`DO $$ BEGIN
      IF NOT pg_has_role('platform_api_rooms_test', 'platform_api_room_events', 'SET') THEN
        GRANT platform_api_room_events TO platform_api_rooms_test WITH INHERIT FALSE, SET TRUE;
      END IF;
    END $$`);
  });
  afterAll(async () => {
    await h.close();
  });

  type Ev = { type: string; payload: object; at: string; agent?: string; task?: string };
  const event = async (e: Ev): Promise<string> => {
    const id = ulid();
    const params = [id, e.agent ?? null, e.task ?? null, e.type, JSON.stringify(e.payload), e.at];
    await withUserContext(h.admin, h.userA, (c) => c.query(EVENT_SQL, [...params, h.userA]));
    return id;
  };
  const json = async <T>(res: Response, status: number): Promise<T> => {
    expect(res.status).toBe(status);
    return (await res.json()) as T;
  };

  /**
   * One answered message as the worker writes it: the message, its task, then the user and agent
   * turns and the agent.reply in one transaction (one now(): `replyAt`). With `postedAt`, the task
   * first posts to a room on its way (an agent.reply via room_post in the room's thread). Returns
   * the event ids.
   */
  const step = async (thread: string, sentAt: string, replyAt: string, postedAt?: string) => {
    const message = await event({
      type: 'message.received',
      payload: { threadId: thread, text: 'q', targetAgentId: h.agentA },
      at: sentAt,
    });
    const task = ulid();
    const taskSql = `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth,
      source_event_id) VALUES ($1, $2, $3, 'normal', 0, $4)`;
    await withUserContext(h.admin, h.userA, async (c) => {
      await c.query(taskSql, [task, h.agentA, h.userA, message]);
      for (const role of ['user', 'agent']) {
        await c.query(TURN_SQL, [ulid(), h.userA, thread, h.agentA, role, task, replyAt]);
      }
    });
    if (postedAt !== undefined) {
      const post = {
        taskId: task,
        threadId: ulid(),
        agentId: h.agentA,
        text: 'p',
        via: 'room_post',
      };
      await event({ type: 'agent.reply', payload: post, at: postedAt, task, agent: h.agentA });
    }
    const payload = { taskId: task, threadId: thread, agentId: h.agentA, text: 'a' };
    const reply = await event({ type: 'agent.reply', payload, at: replyAt, task, agent: h.agentA });
    return { message, reply, task };
  };

  const fork = (thread: string, atMessageId: string, user: 'a' | 'b' = 'a') =>
    h.call('POST', `/v1/threads/${thread}:fork`, user, { agentId: h.agentA, atMessageId });
  /** The tasks whose turns memory-engine keeps from `thread` for the fork `forked`. */
  const keptTasks = async (thread: string, forked: string): Promise<string[]> => {
    const state = await json<{ parent_cutoff_at: string; parent_thread_id: string; title: string }>(
      await h.call('GET', `/v1/threads/${forked}/state`, 'a'),
      HTTP_OK,
    );
    expect(state.parent_thread_id).toBe(thread);
    const rows = await withUserContext(h.admin, h.userA, (c) =>
      c.query<{ task_id: string }>(KEPT_TURNS_SQL, [thread, state.parent_cutoff_at]),
    );
    return rows.rows.map((r) => r.task_id);
  };

  it('keeps the history turns up to the forked message or reply, and none after', async () => {
    const thread = ulid();
    const one = await step(thread, '2026-11-30T10:00:00.100Z', '2026-11-30T10:00:05.123456Z');
    const two = await step(thread, '2026-11-30T10:01:00.100Z', '2026-11-30T10:01:05.987654Z');
    const unanswered = await event({
      type: 'message.received',
      payload: { threadId: thread, text: 'q', targetAgentId: h.agentA },
      at: '2026-11-30T10:02:00.000Z',
    });
    const forkAt = async (messageId: string): Promise<string[]> => {
      const body = await json<{ threadId: string }>(await fork(thread, messageId), HTTP_CREATED);
      return keptTasks(thread, body.threadId);
    };
    // A user message's turns are written with its reply, so both come along; the next step's do not.
    expect(await forkAt(one.message)).toEqual([one.task, one.task]);
    expect(await forkAt(one.reply)).toEqual([one.task, one.task]);
    expect(await forkAt(two.reply)).toEqual([one.task, one.task, two.task, two.task]);
    // A message with no turn yet cuts at its own time: everything before it.
    expect(await forkAt(unanswered)).toEqual([one.task, one.task, two.task, two.task]);
  });

  it('cuts a message whose task posted to a room on its way at its own reply', async () => {
    const thread = ulid();
    // Sent at :00, posted to the room at :04, answered at :09.
    const posted = await step(
      thread,
      '2026-11-30T10:30:00Z',
      '2026-11-30T10:30:09Z',
      '2026-11-30T10:30:04Z',
    );
    const body = await json<{ threadId: string }>(await fork(thread, posted.message), HTTP_CREATED);
    expect(await keptTasks(thread, body.threadId)).toEqual([posted.task, posted.task]);
  });

  it('refuses a fork of another thread’s message, or of another user’s thread', async () => {
    const thread = ulid();
    const { message } = await step(thread, '2026-11-30T11:00:00Z', '2026-11-30T11:00:01Z');
    expect((await fork(ulid(), message)).status).toBe(HTTP_NOT_FOUND);
    expect((await fork(thread, ulid())).status).toBe(HTTP_NOT_FOUND);
    expect((await fork(thread, message, 'b')).status).toBe(HTTP_NOT_FOUND);
  });

  it('titles a fork after its parent and shows none of the parent in its own history', async () => {
    const thread = ulid();
    const { reply } = await step(thread, '2026-11-30T12:00:00Z', '2026-11-30T12:00:01Z');
    await h.call('PATCH', `/v1/threads/${thread}`, 'a', { title: 'Trip', expected_version: 0 });
    const { threadId } = await json<{ threadId: string }>(await fork(thread, reply), HTTP_CREATED);
    const state = await json<object>(
      await h.call('GET', `/v1/threads/${threadId}/state`, 'a'),
      200,
    );
    expect(state).toMatchObject({ title: 'Fork of Trip', agent_id: h.agentA, version: 1 });
    const page = `/v1/threads/${threadId}/events?latest=true&messages=30`;
    expect(await json<object>(await h.call('GET', page, 'a'), HTTP_OK)).toMatchObject({
      events: [],
    });
    // Before its first message it is listed, and renamed and archived like any 1:1 thread.
    const listPath = `/v1/agents/${h.agentA}/threads`;
    const threads = async () =>
      (await json<{ threads: object[] }>(await h.call('GET', listPath, 'a'), HTTP_OK)).threads;
    expect((await threads())[0]).toMatchObject({ thread_id: threadId, title: 'Fork of Trip' });
    expect((await threads())[0]).toMatchObject({ preview: 'a', last_event_id: threadId });
    const path = `/v1/threads/${threadId}`;
    const renamed = await h.call('PATCH', path, 'a', { title: 'Retry', expected_version: 1 });
    expect(await json<object>(renamed, HTTP_OK)).toMatchObject({ title: 'Retry', version: 2 });
    const archived = await h.call('PATCH', path, 'a', { archived: true, expected_version: 2 });
    expect(archived.status).toBe(HTTP_OK);
    expect(await threads()).not.toContainEqual(expect.objectContaining({ thread_id: threadId }));
  });

  it('keeps thread state per user and answers 409 with the current state', async () => {
    const thread = ulid();
    await step(thread, '2026-11-30T13:00:00Z', '2026-11-30T13:00:01Z');
    const path = `/v1/threads/${thread}`;
    const saved = await h.call('PATCH', path, 'a', { goal: 'Ship it', expected_version: 0 });
    expect(await json<object>(saved, HTTP_OK)).toMatchObject({ goal: 'Ship it', version: 1 });
    const stale = await h.call('PATCH', path, 'a', { archived: true, expected_version: 0 });
    expect(await json<object>(stale, HTTP_CONFLICT)).toMatchObject({ state: { version: 1 } });
    expect(await json<object>(await h.call('GET', `${path}/state`, 'b'), HTTP_OK)).toMatchObject({
      version: 0,
      goal: null,
    });
    expect((await h.call('PATCH', path, 'b', { goal: 'x', expected_version: 0 })).status).toBe(
      HTTP_NOT_FOUND,
    );
  });

  it('answers 400 for a version past int4 or a NUL in the title or goal', async () => {
    const thread = ulid();
    await step(thread, '2026-11-30T13:30:00Z', '2026-11-30T13:30:01Z');
    const path = `/v1/threads/${thread}`;
    for (const body of [
      { title: 'x', expected_version: 2 ** 31 },
      { title: 'a\u0000b', expected_version: 0 },
      { goal: 'a\u0000b', expected_version: 0 },
    ]) {
      expect((await h.call('PATCH', path, 'a', body)).status).toBe(HTTP_BAD_REQUEST);
    }
  });

  it('writes no state row for a PATCH or fork that waits on the purge of the thread’s agent', async () => {
    const gone = await h.newAgent('a');
    const thread = ulid();
    const message = await event({
      type: 'message.received',
      payload: { threadId: thread, text: 'q', targetAgentId: gone },
      at: '2026-11-30T13:45:00Z',
    });
    const purge = await h.admin.connect();
    try {
      await purge.query('BEGIN');
      await purge.query("SELECT set_config('app.user_id', $1, true)", [h.userA]);
      await purge.query("UPDATE registry.agent SET status = 'archived' WHERE id = $1", [gone]);
      await purge.query('SELECT registry.purge_agent($1, $2)', [gone, ulid()]);
      const patched = h.call('PATCH', `/v1/threads/${thread}`, 'a', {
        goal: 'x',
        expected_version: 0,
      });
      const forked = h.call('POST', `/v1/threads/${thread}:fork`, 'a', {
        agentId: gone,
        atMessageId: message,
      });
      await purge.query('COMMIT');
      expect((await patched).status).toBe(HTTP_NOT_FOUND);
      expect((await forked).status).toBe(HTTP_NOT_FOUND);
    } finally {
      purge.release();
    }
    const rows = await withUserContext(h.admin, h.userA, (c) =>
      c.query('SELECT 1 FROM runtime.thread_state WHERE thread_id = $1 OR agent_id = $2', [
        thread,
        gone,
      ]),
    );
    expect(rows.rows).toEqual([]);
  });

  it("sets a room's goal with no agent", async () => {
    const created = await h.call('POST', '/v1/rooms', 'a', {
      title: 'Team',
      agent_ids: [h.agentA, h.agentA2],
    });
    const room = await json<{ id: string }>(created, 201);
    const res = await h.call('PATCH', `/v1/threads/${room.id}`, 'a', {
      goal: 'Plan',
      expected_version: 0,
    });
    expect(await json<object>(res, HTTP_OK)).toMatchObject({ agent_id: null, goal: 'Plan' });
  });

  it("answers a purged room's thread as not found and writes it no state row", async () => {
    const created = await h.call('POST', '/v1/rooms', 'a', {
      title: 'Gone',
      agent_ids: [h.agentA],
    });
    const room = await json<{ id: string; version: number }>(created, HTTP_CREATED);
    // What the log keeps of the room: a routine delivery, a /btw message and a task's model call.
    const delivery = { taskId: ulid(), threadId: room.id, agentId: h.agentA, text: 'r' };
    await event({
      type: 'agent.reply',
      payload: { ...delivery, via: 'routine_delivery' },
      at: '2026-11-30T14:30:00Z',
    });
    const btw = { threadId: room.id, text: 'q', targetAgentId: h.agentA };
    const message = await event({
      type: 'message.received',
      payload: btw,
      at: '2026-11-30T14:30:01Z',
    });
    const task = ulid();
    const taskCreated = { taskId: task, ownerAgentId: h.agentA, threadId: room.id };
    await event({ type: 'task.created', payload: taskCreated, at: '2026-11-30T14:30:02Z', task });
    const call = { taskId: task, model: 'm', inputTokens: 9, outputTokens: 1 };
    await event({ type: 'step.model_call', payload: call, at: '2026-11-30T14:30:03Z', task });
    const archive = { archived: true, expected_version: room.version };
    expect((await h.call('PATCH', `/v1/rooms/${room.id}`, 'a', archive)).status).toBe(HTTP_OK);
    expect((await h.call('DELETE', `/v1/rooms/${room.id}`, 'a')).status).toBe(204);
    const path = `/v1/threads/${room.id}`;
    const patched = await h.call('PATCH', path, 'a', { goal: 'x', expected_version: 0 });
    expect(patched.status).toBe(HTTP_NOT_FOUND);
    expect((await fork(room.id, message)).status).toBe(HTTP_NOT_FOUND);
    expect((await h.call('POST', `${path}:compact`, 'a')).status).toBe(HTTP_NOT_FOUND);
    const state = await json<object>(await h.call('GET', `${path}/state`, 'a'), HTTP_OK);
    expect(state).toMatchObject({ version: 0, agent_id: null, goal: null });
    const context = await json<object>(await h.call('GET', `${path}/context`, 'a'), HTTP_OK);
    expect(context).toMatchObject({ inputTokens: 0, model: null });
    const rows = await withUserContext(h.admin, h.userA, (c) =>
      c.query('SELECT 1 FROM runtime.thread_state WHERE $1 IN (thread_id, parent_thread_id)', [
        room.id,
      ]),
    );
    expect(rows.rows).toEqual([]);
  });

  it('records a compact request and shows thread.compacted in history to its owner only', async () => {
    const thread = ulid();
    await step(thread, '2026-11-30T14:00:00Z', '2026-11-30T14:00:01Z');
    const res = await h.call('POST', `/v1/threads/${thread}:compact`, 'a');
    expect(await json<object>(res, HTTP_ACCEPTED)).toEqual({ threadId: thread, agentId: h.agentA });
    const stored = await withUserContext(h.admin, h.userA, (c) =>
      c.query(
        `SELECT agent_id, payload, source, trust FROM event_log.event
         WHERE type = 'thread.compact_requested' AND payload->>'threadId' = $1`,
        [thread],
      ),
    );
    expect(stored.rows).toEqual([
      {
        agent_id: h.agentA,
        payload: { threadId: thread, agentId: h.agentA },
        source: 'platform-api',
        trust: 'user',
      },
    ]);
    const payload = { threadId: thread, summaryUntil: '2026-11-30T14:00:01Z', turnCount: 2 };
    const compacted = await event({
      type: 'thread.compacted',
      payload,
      at: '2026-11-30T14:00:02Z',
    });
    const page = `/v1/threads/${thread}/events?latest=true&messages=30`;
    const mine = await json<{ events: { id: string }[] }>(await h.call('GET', page, 'a'), HTTP_OK);
    expect(mine.events.map((e) => e.id)).toContain(compacted);
    const after = `/v1/threads/${thread}/events?limit=50`;
    const forward = await json<{ events: { id: string }[] }>(await h.call('GET', after, 'a'), 200);
    expect(forward.events.map((e) => e.id)).toContain(compacted);
    const theirs = await json<{ events: unknown[] }>(await h.call('GET', page, 'b'), HTTP_OK);
    expect(theirs.events).toEqual([]);
  });

  it('shows thread.computer_restarted in the history of its own thread only', async () => {
    const thread = ulid();
    const other = ulid();
    await step(thread, '2026-12-01T10:00:00Z', '2026-12-01T10:00:01Z');
    await step(other, '2026-12-01T10:00:00Z', '2026-12-01T10:00:01Z');
    const payload = { threadId: thread, kind: 'fallback', sourceEventId: ulid() };
    const restarted = await event({
      type: 'thread.computer_restarted',
      payload,
      at: '2026-12-01T10:00:02Z',
    });
    const page = (t: string) => `/v1/threads/${t}/events?latest=true&messages=30`;
    const forward = `/v1/threads/${thread}/events?limit=50`;
    const ids = async (path: string, who: 'a' | 'b'): Promise<string[]> =>
      (
        await json<{ events: { id: string }[] }>(await h.call('GET', path, who), HTTP_OK)
      ).events.map((e) => e.id);
    expect(await ids(page(thread), 'a')).toContain(restarted);
    expect(await ids(forward, 'a')).toContain(restarted);
    expect(await ids(page(other), 'a')).not.toContain(restarted);
    expect(await ids(page(thread), 'b')).toEqual([]);
  });

  it("reads the context use of the thread's newest task, for its owner only", async () => {
    const thread = ulid();
    const task = ulid();
    const created = { taskId: task, ownerAgentId: h.agentA, threadId: thread };
    await event({ type: 'task.created', payload: created, at: '2026-11-30T15:00:00Z', task });
    const callLog = [{ provider: 'p', model: 'm', inputTokens: 1234 }];
    const call = { taskId: task, model: 'm', inputTokens: 5000, outputTokens: 1, callLog };
    await event({ type: 'step.model_call', payload: call, at: '2026-11-30T15:00:01Z', task });
    const path = `/v1/threads/${thread}/context`;
    expect(await json<object>(await h.call('GET', path, 'a'), HTTP_OK)).toEqual({
      inputTokens: 1234,
      contextWindow: 200_000,
      model: 'm',
      at: '2026-11-30T15:00:01.000Z',
      estimated: true,
    });
    expect(await json<object>(await h.call('GET', path, 'b'), HTTP_OK)).toMatchObject({
      inputTokens: 0,
    });
  });
});
