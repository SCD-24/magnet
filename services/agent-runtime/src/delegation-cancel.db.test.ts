import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectDelegationResult } from './delegation-result.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const PLAIN = '@worker could not complete the task (failed)';

/**
 * #1428 P5: a cancelled delegate's reason is read from its owner's own task.cancelled event,
 * as runtime_service. Since migration 0307 that role may read every tenant's task.cancelled rows, so
 * row-level security does not bound this read: the `user_id` filter in the query does, and only this
 * test proves it (the unit tests use a fake pool).
 */
describe.skipIf(!DATABASE_URL)('cancelled delegation reason (postgres)', () => {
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
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [id, `cr-${id}`]),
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

  /** A task.cancelled event of `owner` for `taskId`. */
  const cancelledEvent = (owner: string, taskId: string, reason: string) =>
    withUserContext(admin, owner, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, $2, 'task.cancelled', $3, now(), $4, 'agent-runtime', 'system')`,
        [ulid(), taskId, JSON.stringify({ taskId, agentId: workerId, reason }), owner],
      ),
    );

  const collected = (childTaskId: string) =>
    collect({
      ...{ userId, taskId: ulid(), senderAgentId: leadId, messageId: ulid(), childTaskId },
      ...{ recipientAgentId: workerId, outcome: 'failed' },
    });

  it(
    "says the child was cancelled with the owner's own reason, not failed",
    async () => {
      const child = ulid();
      await cancelledEvent(userId, child, 'user');
      expect(await collected(child)).toEqual({
        content: "@worker's task was cancelled (user) before it answered.",
        isError: true,
      });
    },
    TIMEOUT_MS,
  );

  it(
    "does not read another user's cancel of the same task id",
    async () => {
      const child = ulid();
      await cancelledEvent(otherUserId, child, 'user');
      expect(await collected(child)).toEqual({ content: PLAIN, isError: true });
    },
    TIMEOUT_MS,
  );

  it(
    "keeps the owner's reason when another user has a newer cancel for the same task id",
    async () => {
      const child = ulid();
      await cancelledEvent(userId, child, 'parent_cancelled');
      await cancelledEvent(otherUserId, child, 'user');
      expect((await collected(child)).content).toBe(
        "@worker's task was cancelled (parent_cancelled) before it answered.",
      );
    },
    TIMEOUT_MS,
  );

  it(
    'keeps the failed text for no cancel event',
    async () => {
      expect((await collected(ulid())).content).toBe(PLAIN);
    },
    TIMEOUT_MS,
  );
});
