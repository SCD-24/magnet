import type pg from 'pg';
import { monotonicFactory } from 'ulid';
import { describe, expect, it } from 'vitest';
import { A, asTenant, dbUrl, fixture, inTx } from './__fixtures__/db.js';
import { latestAgentThread, listAgentThreads } from './agent-threads.js';

const EVENT_SQL = `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, now(), $4, 'test', $5)`;
const ROOM_SQL = `INSERT INTO runtime.room (id, user_id, title) VALUES ($1, $2, 'Room')`;

// Monotonic so back-to-back events within one millisecond still sort in insertion order.
const ulid = monotonicFactory();
const agent = fixture('T1');
const other = fixture('T2');

const asStore = (c: pg.Client): pg.PoolClient => c as unknown as pg.PoolClient;

async function received(c: pg.Client, threadId: string, targetAgentId?: string): Promise<void> {
  const payload = { threadId, text: 'hi', mentions: [], targetAgentId };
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
      const room = ulid();
      await c.query(ROOM_SQL, [room, A]);
      await received(c, older, agent);
      await received(c, newer, agent);
      await received(c, ulid(), other);
      await received(c, room, agent);
      await reply(c, ulid());
      await reply(c, room, 'routine_delivery');
      const last = await reply(c, delivered, 'routine_delivery');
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
});
