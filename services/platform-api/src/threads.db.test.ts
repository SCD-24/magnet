/**
 * GET /v1/agents/:id/threads over real Postgres RLS: the caller's 1:1 threads with one agent,
 * newest first, never another user's, another agent's or a room's.
 *
 * Needs a Postgres (`DATABASE_URL`, migrated on start); skipped cleanly without it. It runs in
 * the DB CI job.
 */
import { withUserContext } from '@magnet/db';
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startRoomsHarness } from './rooms-harness.js';
import type { RoomsHarness } from './rooms-harness.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
// Monotonic so back-to-back events within one millisecond still sort in insertion order.
const ulid = monotonicFactory();

interface ThreadsBody {
  threads: {
    thread_id: string;
    last_event_id: string;
    last_activity_at: string;
    title?: string;
    preview?: string;
    archived?: boolean;
  }[];
}

describe.skipIf(databaseUrl === undefined)('agent thread list (requires DATABASE_URL)', () => {
  let h: RoomsHarness;

  beforeAll(async () => {
    h = await startRoomsHarness(databaseUrl ?? '');
  });
  afterAll(async () => {
    await h.close();
  });

  const send = async (
    userId: string,
    threadId: string,
    targetAgentId?: string,
    text = 'hi',
  ): Promise<void> => {
    const payload = { threadId, text, mentions: [], targetAgentId };
    await withUserContext(h.admin, userId, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, 'message.received', $2, now(), $3, 'web-app', 'user')`,
        [ulid(), JSON.stringify(payload), userId],
      ),
    );
  };
  const list = async (agentId: string, user: 'a' | 'b' = 'a', query = ''): Promise<ThreadsBody> => {
    const res = await h.call('GET', `/v1/agents/${agentId}/threads${query}`, user);
    expect(res.status).toBe(HTTP_OK);
    return (await res.json()) as ThreadsBody;
  };

  it('lists the 1:1 threads with the agent, most recent activity first', async () => {
    const agent = await h.newAgent('a');
    const older = ulid();
    const newer = ulid();
    await send(h.userA, older, agent);
    await send(h.userA, newer, agent);
    await send(h.userA, older, agent);
    const body = await list(agent);
    expect(body.threads.map((t) => t.thread_id)).toEqual([older, newer]);
    expect(Number.isNaN(Date.parse(body.threads[0]?.last_activity_at ?? ''))).toBe(false);
    expect(body.threads[0]?.last_event_id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
  });

  it('lists a thread whose only activity is a routine delivery', async () => {
    const agent = await h.newAgent('a');
    const thread = ulid();
    const payload = {
      taskId: null,
      threadId: thread,
      agentId: agent,
      text: 'done',
      via: 'routine_delivery',
    };
    await withUserContext(h.admin, h.userA, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, 'agent.reply', $2, now(), $3, 'web-app', 'untrusted')`,
        [ulid(), JSON.stringify(payload), h.userA],
      ),
    );
    expect((await list(agent)).threads.map((t) => t.thread_id)).toEqual([thread]);
  });

  it('honours limit', async () => {
    const agent = await h.newAgent('a');
    const first = ulid();
    const second = ulid();
    await send(h.userA, first, agent);
    await send(h.userA, second, agent);
    const body = await list(agent, 'a', '?limit=1');
    expect(body.threads.map((t) => t.thread_id)).toEqual([second]);
    const bad = await h.call('GET', `/v1/agents/${agent}/threads?limit=0`, 'a');
    expect(bad.status).toBe(HTTP_BAD_REQUEST);
  });

  it("only lists the requested agent's threads", async () => {
    const one = await h.newAgent('a');
    const two = await h.newAgent('a');
    const thread = ulid();
    await send(h.userA, thread, one);
    expect((await list(two)).threads).toEqual([]);
    expect((await list(one)).threads.map((t) => t.thread_id)).toEqual([thread]);
  });

  it("never shows A's threads to B", async () => {
    const agent = await h.newAgent('a');
    const thread = ulid();
    await send(h.userA, thread, agent);
    expect((await list(agent, 'b')).threads).toEqual([]);
    // Even when B sends to the same agent id and thread id, only B's own rows count.
    await send(h.userB, thread, agent);
    const mine = await list(agent, 'a');
    expect(mine.threads.map((t) => t.thread_id)).toEqual([thread]);
  });

  it('excludes room threads and messages without a target agent', async () => {
    const agent = h.agentA;
    const created = await h.call('POST', '/v1/rooms', 'a', {
      title: 'Team',
      agent_ids: [h.agentA, h.agentA2],
    });
    const room = (await created.json()) as { id: string };
    // A room message with a (stray) target agent, and a plain room message without one.
    await send(h.userA, room.id, agent);
    await send(h.userA, room.id);
    await send(h.userA, ulid());
    const ids = (await list(agent)).threads.map((t) => t.thread_id);
    expect(ids).not.toContain(room.id);
  });

  const reply = async (threadId: string, agentId: string, text: string): Promise<void> => {
    const payload = { taskId: ulid(), threadId, agentId, text };
    await withUserContext(h.admin, h.userA, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, 'agent.reply', $2, now(), $3, 'agent-runtime', 'system')`,
        [ulid(), JSON.stringify(payload), h.userA],
      ),
    );
  };
  const patch = async (threadId: string, body: Record<string, unknown>): Promise<void> => {
    const res = await h.call('PATCH', `/v1/threads/${threadId}`, 'a', body);
    expect(res.status).toBe(HTTP_OK);
  };

  it('titles a thread by its first message, or its stored title, and previews the newest', async () => {
    const agent = await h.newAgent('a');
    const thread = ulid();
    const first = 'a'.repeat(100);
    await send(h.userA, thread, agent, first);
    await send(h.userA, thread, agent, 'second');
    await reply(thread, agent, 'b'.repeat(200));
    const [listed] = (await list(agent)).threads;
    expect(listed).toMatchObject({ title: 'a'.repeat(80), preview: 'b'.repeat(120) });
    expect(listed?.archived).toBe(false);
    await patch(thread, { title: 'Trip plans', expected_version: 0 });
    expect((await list(agent)).threads[0]?.title).toBe('Trip plans');
  });

  it('leaves archived threads out unless include_archived=1', async () => {
    const agent = await h.newAgent('a');
    const [kept, archived] = [ulid(), ulid()];
    await send(h.userA, archived, agent);
    await send(h.userA, kept, agent);
    await patch(archived, { archived: true, expected_version: 0 });
    expect((await list(agent)).threads.map((t) => t.thread_id)).toEqual([kept]);
    const all = await list(agent, 'a', '?include_archived=1');
    expect(all.threads.map((t) => [t.thread_id, t.archived])).toEqual([
      [kept, false],
      [archived, true],
    ]);
    // B's state never reaches A's list, and a bad flag is refused.
    expect((await list(agent, 'b', '?include_archived=1')).threads).toEqual([]);
    const bad = await h.call('GET', `/v1/agents/${agent}/threads?include_archived=yes`, 'a');
    expect(bad.status).toBe(HTTP_BAD_REQUEST);
  });
});
