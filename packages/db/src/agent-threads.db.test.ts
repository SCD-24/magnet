import type pg from 'pg';
import { monotonicFactory } from 'ulid';
import { describe, expect, it } from 'vitest';
import { A, B, asTenant, dbUrl, fixture, inTx } from './__fixtures__/db.js';
import { latestAgentThread, listAgentThreads, threadAgent } from './agent-threads.js';

const EVENT_SQL = `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, now(), $4, 'test', $5)`;
const ROOM_SQL = `INSERT INTO runtime.room (id, user_id, title) VALUES ($1, $2, 'Room')`;
const STATE_SQL = `INSERT INTO runtime.thread_state (thread_id, user_id, title, archived_at)
  VALUES ($1, $2, $3, $4)`;

// Monotonic so back-to-back events within one millisecond still sort in insertion order.
const ulid = monotonicFactory();
const agent = fixture('T1');
const other = fixture('T2');

const asStore = (c: pg.Client): pg.PoolClient => c as unknown as pg.PoolClient;

/** Archive and permanently delete the room, as DELETE /v1/rooms/:id does (runtime.purge_room). */
async function purgeRoom(c: pg.Client, room: string): Promise<void> {
  await c.query('UPDATE runtime.room SET archived_at = now() WHERE id = $1', [room]);
  const res = await c.query<{ r: string }>('SELECT runtime.purge_room($1, $2) AS r', [
    room,
    ulid(),
  ]);
  expect(res.rows[0]?.r).toBe('deleted');
}

async function received(
  c: pg.Client,
  threadId: string,
  targetAgentId?: string,
  text = 'hi',
): Promise<void> {
  const payload = { threadId, text, mentions: [], targetAgentId };
  await c.query(EVENT_SQL, [ulid(), 'message.received', JSON.stringify(payload), A, 'user']);
}

async function reply(c: pg.Client, threadId: string, via?: string): Promise<string> {
  const id = ulid();
  const payload = { taskId: fixture('TK'), threadId, agentId: agent, text: 'done', via };
  await c.query(EVENT_SQL, [id, 'agent.reply', JSON.stringify(payload), A, 'untrusted']);
  return id;
}

describe.skipIf(!dbUrl)('agent threads (integration)', () => {
  it("lists the user's 1:1 threads with the agent, newest first, with routine deliveries", async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      const older = ulid();
      const newer = ulid();
      const delivered = ulid();
      const [room, purged] = [ulid(), ulid()];
      await c.query(ROOM_SQL, [room, A]);
      await c.query(ROOM_SQL, [purged, A]);
      await received(c, older, agent);
      await received(c, newer, agent);
      await received(c, ulid(), other);
      await received(c, room, agent);
      await reply(c, ulid());
      await reply(c, room, 'routine_delivery');
      const last = await reply(c, delivered, 'routine_delivery');
      // A purged room's events stay in the log; its thread is still no 1:1 thread.
      await received(c, purged, agent);
      await reply(c, purged, 'routine_delivery');
      await purgeRoom(c, purged);
      const threads = await listAgentThreads(asStore(c), A, agent, 10);
      expect(threads.map((t) => t.thread_id)).toEqual([delivered, newer, older]);
      expect(threads[0]?.last_event_id).toBe(last);
      expect(Number.isNaN(Date.parse(threads[0]?.last_activity_at ?? ''))).toBe(false);
      expect(await listAgentThreads(asStore(c), A, agent, 1)).toHaveLength(1);
      expect(await latestAgentThread(asStore(c), A, agent)).toBe(delivered);
      expect(await latestAgentThread(asStore(c), A, fixture('T3'))).toBeNull();
    });
  });

  it('lists a thread that holds only a work-item budget notice', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      const chat = ulid();
      const noticeOnly = ulid();
      const room = ulid();
      await c.query(ROOM_SQL, [room, A]);
      await received(c, chat, agent);
      await reply(c, room, 'work_item_notice');
      await reply(c, noticeOnly, 'work_item_notice');
      const threads = await listAgentThreads(asStore(c), A, agent, 10);
      expect(threads.map((t) => t.thread_id)).toEqual([noticeOnly, chat]);
      expect(await latestAgentThread(asStore(c), A, agent)).toBe(noticeOnly);
      // Another agent's notice opens nothing for this one.
      expect(await listAgentThreads(asStore(c), A, other, 10)).toEqual([]);
    });
  });

  it('titles, previews and flags each thread, and leaves archived ones out unless asked', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      const [titled, derived, archived, bare] = [ulid(), ulid(), ulid(), ulid()];
      await received(c, archived, agent);
      await received(c, derived, agent, `${'t'.repeat(90)}`);
      await received(c, derived, agent, 'later');
      await received(c, titled, agent, 'first');
      await reply(c, bare, 'routine_delivery');
      await c.query(STATE_SQL, [titled, A, 'Stored', null]);
      await c.query(STATE_SQL, [archived, A, null, new Date()]);
      const shown = await listAgentThreads(asStore(c), A, agent, 10);
      expect(
        shown.map(({ thread_id, title, preview, archived: a }) => [thread_id, title, preview, a]),
      ).toEqual([
        [bare, undefined, 'done', false],
        [titled, 'Stored', 'first', false],
        [derived, 't'.repeat(80), 'later', false],
      ]);
      const all = await listAgentThreads(asStore(c), A, agent, 10, true);
      expect(all.find((t) => t.thread_id === archived)?.archived).toBe(true);
      // The limit counts only listed threads, and latestAgentThread skips archived ones too, even
      // the one with the newest activity.
      expect(await listAgentThreads(asStore(c), A, agent, 1)).toHaveLength(1);
      await received(c, archived, agent);
      expect(await latestAgentThread(asStore(c), A, agent)).toBe(bare);
    });
  });

  it('lists a fork before its first message, previewed by the newest parent message it keeps', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [A, `at-${A}`]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agent,
        A,
      ]);
      const parent = ulid();
      await received(c, parent, agent, 'kept');
      // The fork keeps the parent up to now(); later messages are after it. The newest message is
      // a side question, which no preview shows.
      const cutoff = (await c.query<{ now: Date }>('SELECT now()')).rows[0]?.now;
      const LATER_SQL = `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source,
        trust) VALUES ($1, 'message.received', $2, now() + interval '1 second', $3, 'test', 'user')`;
      for (const [text, side] of [
        ['after the fork', undefined],
        ['aside', true],
      ] as const) {
        const payload = { threadId: parent, text, mentions: [], targetAgentId: agent, side };
        await c.query(LATER_SQL, [ulid(), JSON.stringify(payload), A]);
      }
      const [fork, archivedFork] = [ulid(), ulid()];
      const FORK_SQL = `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id, title,
        parent_thread_id, parent_cutoff_at, archived_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`;
      await c.query(FORK_SQL, [fork, A, agent, 'Fork of chat', parent, cutoff, null]);
      await c.query(FORK_SQL, [archivedFork, A, agent, 'Gone', parent, cutoff, new Date()]);
      const shown = await listAgentThreads(asStore(c), A, agent, 10);
      expect(shown.map(({ thread_id, title, preview }) => [thread_id, title, preview])).toEqual([
        [fork, 'Fork of chat', 'kept'],
        [parent, 'kept', 'after the fork'],
      ]);
      expect(shown[0]?.last_event_id).toBe(fork);
      expect(await listAgentThreads(asStore(c), A, agent, 1)).toHaveLength(1);
      const all = await listAgentThreads(asStore(c), A, agent, 10, true);
      expect(all.map((t) => t.thread_id)).toEqual([archivedFork, fork, parent]);
      expect(await listAgentThreads(asStore(c), A, other, 10)).toEqual([]);
      // After /rewind (fork, archive the parent) deliveries go to the fork before its first
      // message, never to the archived fork; with every thread archived there is none.
      expect(await latestAgentThread(asStore(c), A, agent)).toBe(fork);
      await c.query(STATE_SQL, [parent, A, null, new Date()]);
      expect(await latestAgentThread(asStore(c), A, agent)).toBe(fork);
      await c.query('UPDATE runtime.thread_state SET archived_at = now() WHERE thread_id = $1', [
        fork,
      ]);
      expect(await latestAgentThread(asStore(c), A, agent)).toBeNull();
      await c.query('UPDATE runtime.thread_state SET archived_at = NULL WHERE thread_id = $1', [
        fork,
      ]);
      await received(c, fork, agent, 'mine');
      const after = await listAgentThreads(asStore(c), A, agent, 1);
      expect(after.map(({ thread_id, preview }) => [thread_id, preview])).toEqual([[fork, 'mine']]);
      expect(await threadAgent(asStore(c), A, fork)).toBe(agent);
    });
  });

  it("finds a 1:1 thread's agent, never a room's (even purged) or another user's", async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      const [chat, delivered, room, stateOnly, purged] = [ulid(), ulid(), ulid(), ulid(), ulid()];
      await c.query(ROOM_SQL, [room, A]);
      await c.query(ROOM_SQL, [purged, A]);
      await received(c, chat, agent);
      await received(c, room, agent);
      await reply(c, delivered, 'routine_delivery');
      await received(c, purged, agent);
      await reply(c, purged, 'work_item_notice');
      expect(await threadAgent(asStore(c), A, purged)).toBeNull();
      await purgeRoom(c, purged);
      expect(await threadAgent(asStore(c), A, purged)).toBeNull();
      await c.query(
        `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id) VALUES ($1, $2, NULL)`,
        [stateOnly, A],
      );
      expect(await threadAgent(asStore(c), A, chat)).toBe(agent);
      expect(await threadAgent(asStore(c), A, delivered)).toBe(agent);
      expect(await threadAgent(asStore(c), A, room)).toBeNull();
      expect(await threadAgent(asStore(c), A, stateOnly)).toBeNull();
      expect(await threadAgent(asStore(c), B, chat)).toBeNull();
    });
  });
});
