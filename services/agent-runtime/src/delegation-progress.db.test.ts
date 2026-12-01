import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectDelegationResult } from './delegation-result.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

/**
 * #884 B: a delegate cancelled at the wait limit reports how far it got, read from its own
 * tool.outcome rows as runtime_service under row-level security (the unit tests use a fake pool).
 */
describe.skipIf(!DATABASE_URL)('timed-out delegation progress (postgres)', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userId, otherUserId, leadId, workerId] = [ulid(), ulid(), ulid(), ulid()];
  const collect = collectDelegationResult({
    pool: runtime,
    agents: { getAgent: () => Promise.resolve({ handle: 'worker' }) },
    newId: ulid,
  });

  beforeAll(async () => {
    for (const id of [userId, otherUserId]) {
      await withUserContext(admin, id, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [id, `dp-${id}`]),
      );
    }
    await withUserContext(admin, userId, async (c) => {
      for (const id of [leadId, workerId]) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [id, userId],
        );
      }
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const outcome = (owner: string, taskId: string, status: string, action = 'write') =>
    withUserContext(admin, owner, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, $2, $3, 'tool.outcome', $4, now(), $5, 'agent-worker', 'system')`,
        [
          ulid(),
          workerId,
          taskId,
          JSON.stringify({ toolRef: 'files', action, status, errorClass: 'ok' }),
          owner,
        ],
      ),
    );

  const timedOut = (childTaskId: string) =>
    collect({
      ...{ userId, taskId: ulid(), senderAgentId: leadId, messageId: ulid(), childTaskId },
      ...{ recipientAgentId: workerId, outcome: 'timed_out' },
    });

  it(
    "counts the child's own tool calls and names the last, and no other task's",
    async () => {
      const child = ulid();
      await outcome(userId, child, 'ok', 'read');
      await outcome(userId, child, 'error', 'write');
      await outcome(userId, child, 'ok', 'edit');
      await outcome(userId, ulid(), 'ok', 'delete');
      const res = await timedOut(child);
      expect(res.isError).toBe(true);
      expect(res.content).toContain('finished 3 tool calls (2 ok); the last was files edit (ok).');
    },
    TIMEOUT_MS,
  );

  it(
    'says nothing of progress for a child with no tool calls, or one owned by another user',
    async () => {
      const none = await timedOut(ulid());
      expect(none.content).toBe('@worker did not finish within 60 minutes; the task was cancelled');
      const foreign = ulid();
      await outcome(otherUserId, foreign, 'ok');
      expect((await timedOut(foreign)).content).toBe(none.content);
    },
    TIMEOUT_MS,
  );
});
