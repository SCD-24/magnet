import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectDelegationResult } from './delegation-result.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const PLAIN = '@worker could not complete the task (failed)';
const SECRET = 'secret text';

/**
 * #1374: a failed delegate's reason is read from its owner's own task.failed event, as
 * runtime_service. That role may read every tenant's task.failed rows, so row-level security does
 * not bound this read: the `user_id` filter in the query does, and only this test proves it (the
 * unit tests use a fake pool).
 */
describe.skipIf(!DATABASE_URL)('failed delegation reason (postgres)', () => {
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
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [id, `fr-${id}`]),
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

  /** A task.failed event of `owner` for `taskId`, carrying an error text that must never leak. */
  const failedEvent = (owner: string, taskId: string, code: string) =>
    withUserContext(admin, owner, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, $2, 'task.failed', $3, now(), $4, 'agent-runtime', 'system')`,
        [ulid(), taskId, JSON.stringify({ code, error: SECRET }), owner],
      ),
    );

  const failed = (childTaskId: string) =>
    collect({
      ...{ userId, taskId: ulid(), senderAgentId: leadId, messageId: ulid(), childTaskId },
      ...{ recipientAgentId: workerId, outcome: 'failed' },
    });

  it(
    "says the fixed phrase of the owner's own failure code, never its error text",
    async () => {
      const child = ulid();
      await failedEvent(userId, child, 'budget');
      const res = await failed(child);
      expect(res).toEqual({
        content: '@worker could not complete the task (failed: it reached its spending limit)',
        isError: true,
      });
      expect(res.content).not.toContain('secret');
    },
    TIMEOUT_MS,
  );

  it(
    "does not read another user's failure of the same task id",
    async () => {
      const child = ulid();
      await failedEvent(otherUserId, child, 'auth');
      const res = await failed(child);
      expect(res).toEqual({ content: PLAIN, isError: true });
      expect(res.content).not.toContain('secret');
    },
    TIMEOUT_MS,
  );

  it(
    "keeps the owner's older reason when another user has a newer event for the same task id",
    async () => {
      const child = ulid();
      await failedEvent(userId, child, 'too_many_tools');
      await failedEvent(otherUserId, child, 'auth');
      const res = await failed(child);
      expect(res.content).toBe(
        '@worker could not complete the task (failed: it has more tools than one model call allows)',
      );
      expect(res.content).not.toContain('secret');
    },
    TIMEOUT_MS,
  );

  it(
    'keeps the plain text for a code with no phrase, and for no event',
    async () => {
      const child = ulid();
      await failedEvent(userId, child, 'output_limit');
      expect((await failed(child)).content).toBe(PLAIN);
      expect((await failed(ulid())).content).toBe(PLAIN);
    },
    TIMEOUT_MS,
  );
});
