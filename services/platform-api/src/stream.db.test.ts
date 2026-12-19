import { AgentMessageStreamFrame } from '@magnet/api-contract';
import { createPool, withUserContext } from '@magnet/db';
import { monotonicFactory, ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { listThreadEvents } from './events.js';
import { nextFrame, useStreamServer } from './stream-harness.js';
import { insertAgentMessage, insertAgentPair, insertMessage } from './test-helpers.js';

const USER_A = ulid();
const USER_B = ulid();
const SECRET = 'top secret agent text';
const databaseUrl = process.env.DATABASE_URL;
const { pool, login } = useStreamServer({ a: USER_A, b: USER_B });

/**
 * Asserts that `firstToB` (registered before the event under test) resolves with a fresh event of
 * B's own: anything leaked to B earlier is ahead of it on the same socket, so it would come first.
 */
async function expectNothingBefore(firstToB: ReturnType<typeof nextFrame>): Promise<void> {
  const sentinel = await insertMessage(pool, USER_B, ulid());
  expect((await firstToB).event?.id).toBe(sentinel);
}

const INSERT_SUB_AGENT = `INSERT INTO runtime.sub_agent
  (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, depth, name, brief,
   tools_ceiling, status)
  VALUES ($1, $2, $3, $4, $4, $5, 1, 'helper', 'b', '[]', 'running')`;

/** The task ids of the next `count` alive frames a socket receives. */
function aliveTasks(ws: Awaited<ReturnType<typeof login>>, count: number): Promise<string[]> {
  const seen: string[] = [];
  return new Promise((resolve) => {
    ws.on('message', (d) => {
      const frame = JSON.parse(String(d)) as { type: string; taskId: string };
      if (frame.type === 'alive') seen.push(frame.taskId);
      if (seen.length === count) resolve(seen);
    });
  });
}

describe.skipIf(databaseUrl === undefined)('stream delivery (requires DATABASE_URL)', () => {
  it('delivers a user event to that user only', async () => {
    const a = await login('a');
    const b = await login('b');
    const toB = nextFrame(b);
    const got = nextFrame(a);
    const id = await insertMessage(pool, USER_A, ulid());
    const frame = await got;
    expect(frame.type).toBe('event');
    expect(frame.event?.id).toBe(id);
    await expectNothingBefore(toB);
    a.close();
    b.close();
  });

  it('delivers thread.computer_restarted live, with its payload, to its owner only (#182)', async () => {
    const threadId = ulid();
    const a = await login('a');
    const b = await login('b');
    const toB = nextFrame(b);
    const got = nextFrame(a);
    const id = ulid();
    const payload = { threadId, kind: 'routine', sourceEventId: ulid() };
    await withUserContext(pool, USER_A, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, 'thread.computer_restarted', $2, now(), $3, 'agent-runtime', 'system')`,
        [id, JSON.stringify(payload), USER_A],
      ),
    );
    const frame = (await got) as {
      type: string;
      event?: { id: string; type: string; payload: unknown };
    };
    expect(frame.type).toBe('event');
    expect(frame.event).toMatchObject({ id, type: 'thread.computer_restarted', payload });
    await expectNothingBefore(toB);
    a.close();
    b.close();
  });

  it("repeats a sub-agent's alive notice for its waiting root task, to its owner only", async () => {
    const [root, child] = [ulid(), ulid()];
    await withUserContext(pool, USER_A, (c) =>
      c.query(INSERT_SUB_AGENT, [ulid(), USER_A, ulid(), root, child]),
    );
    const a = await login('a');
    const b = await login('b');
    const toB = nextFrame(b);
    const got = aliveTasks(a, 2);
    // A notice naming A's child task under B's user id reaches B as B's own frame only.
    const forged = aliveTasks(b, 1);
    await pool.query("SELECT pg_notify('task_alive', $1)", [
      JSON.stringify({ user_id: USER_A, task_id: child }),
    ]);
    expect(await got).toEqual([child, root]);
    await expectNothingBefore(toB);
    await pool.query("SELECT pg_notify('task_alive', $1)", [
      JSON.stringify({ user_id: USER_B, task_id: child }),
    ]);
    expect(await forged).toEqual([child]);
    await expectNothingBefore(nextFrame(b));
    a.close();
    b.close();
  });

  it('sends an agent message as an item with its text, to its owner only', async () => {
    const threadId = ulid();
    const agents = await insertAgentPair(pool, USER_A);
    const a = await login('a');
    const b = await login('b');
    const toB = nextFrame(b);
    const got = nextFrame(a);
    const { eventId } = await insertAgentMessage(pool, {
      userId: USER_A,
      threadId,
      text: SECRET,
      ...agents,
    });
    const raw = await got;
    const frame = AgentMessageStreamFrame.parse(raw);
    expect(frame.event).toMatchObject({
      type: 'agent_message',
      id: eventId,
      thread_id: threadId,
      text: SECRET,
    });
    await expectNothingBefore(toB);
    a.close();
    b.close();
  });

  it('sends nothing for an agent.message event without a visible message', async () => {
    const agents = await insertAgentPair(pool, USER_B);
    const b = await login('b');
    const toB = nextFrame(b);
    await insertAgentMessage(pool, {
      userId: USER_B,
      threadId: ulid(),
      text: SECRET,
      eventOnly: true,
      ...agents,
    });
    await expectNothingBefore(toB);
    b.close();
  });
});

describe.skipIf(databaseUrl === undefined)(
  'judge blocks in thread history (requires DATABASE_URL)',
  () => {
    const reader = createPool(databaseUrl ?? 'postgres://unused@localhost/unused');
    reader.on('connect', (c) => void c.query('SET ROLE platform_api_reader'));
    afterAll(() => reader.end());

    const eventUlid = monotonicFactory();
    async function insertEvent(
      userId: string,
      type: string,
      payload: unknown,
      taskId: string | null,
    ): Promise<string> {
      const id = eventUlid();
      await withUserContext(pool, userId, (c) =>
        c.query(
          `INSERT INTO event_log.event (id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, $2, $3, $4, now(), $5, 'policy-guard', 'system')`,
          [id, taskId, type, JSON.stringify(payload), userId],
        ),
      );
      return id;
    }

    const decision = (outcome: string, stage: string, extra: Record<string, unknown> = {}) => ({
      decision_id: ulid(),
      request_id: ulid(),
      outcome,
      stage,
      tool_ref: 'shell.run',
      ...extra,
    });

    it('returns a judge block once, in order, in its own thread only and never for another user', async () => {
      const [thread, other, task, otherTask] = [ulid(), ulid(), ulid(), ulid()];
      const first = await insertEvent(USER_A, 'message.received', { threadId: thread }, null);
      await insertEvent(USER_A, 'task.created', { threadId: thread }, task);
      await insertEvent(USER_A, 'task.created', { threadId: other }, otherTask);
      const payload = decision('block', 'judge', { judge_reason: 'deletes the repo' });
      const judge = await insertEvent(USER_A, 'policy.decision', payload, task);
      const hidden = [
        decision('allow', 'judge'),
        decision('ask', 'judge'),
        decision('block', 'rules'),
        decision('block', 'judge'),
      ];
      for (const p of hidden.slice(0, 3)) {
        await insertEvent(USER_A, 'policy.decision', p, task);
      }
      // A judge block of another thread's task, and the same task id under user B (RLS).
      await insertEvent(USER_A, 'policy.decision', hidden[3], otherTask);
      await insertEvent(USER_B, 'task.created', { threadId: thread }, task);
      await insertEvent(USER_B, 'policy.decision', hidden[3], task);
      const last = await insertEvent(USER_A, 'message.received', { threadId: thread }, null);

      const items = await listThreadEvents(reader, USER_A, thread, null, 50);
      expect(items.map((i) => i.id).filter((id) => [first, judge, last].includes(id))).toEqual([
        first,
        judge,
        last,
      ]);
      const decisions = items.filter((i) => i.type === 'policy.decision');
      expect(decisions).toEqual([expect.objectContaining({ id: judge, payload })]);
      expect(items.filter((i) => i.type === 'task.created')).toHaveLength(1);

      const page = await listThreadEvents(reader, USER_A, thread, first, 2);
      expect(page.map((i) => i.id)).toContain(judge);
      const after = await listThreadEvents(reader, USER_A, thread, judge, 50);
      expect(after.map((i) => i.id)).not.toContain(judge);

      const asB = await listThreadEvents(reader, USER_B, thread, null, 50);
      expect(asB.filter((i) => i.type === 'policy.decision')).toEqual([
        expect.objectContaining({ payload: hidden[3] }),
      ]);
      expect(asB.map((i) => i.id)).not.toContain(judge);
    });
  },
);
