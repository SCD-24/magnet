import { AgentMessageStreamFrame } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { ulid } from 'ulid';
import { describe, expect, it } from 'vitest';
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
