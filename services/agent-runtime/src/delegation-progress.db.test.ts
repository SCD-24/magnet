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

  // `id` and `at` default to a fresh ulid and the database clock; a test that must not depend on
  // either (ulid() order is random within one millisecond) passes both.
  const outcome = (
    owner: string,
    taskId: string,
    status: string,
    action = 'write',
    { id = ulid(), at = null }: { id?: string; at?: string | null } = {},
  ) =>
    withUserContext(admin, owner, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, $2, $3, 'tool.outcome', $4, COALESCE($6::timestamptz, now()), $5, 'agent-worker', 'system')`,
        [
          id,
          workerId,
          taskId,
          JSON.stringify({ toolRef: 'files', action, status, errorClass: 'ok' }),
          owner,
          at,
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
    'names the tool that finished last by time, whatever order the event ids sort in',
    async () => {
      const child = ulid();
      // Ids as ulid() can mint them within one millisecond: the later call has the smaller id.
      const [high, low] = [ulid(), ulid()].sort().reverse() as [string, string];
      await outcome(userId, child, 'ok', 'read', { id: high, at: '2026-01-01T00:00:00Z' });
      await outcome(userId, child, 'error', 'write', { id: low, at: '2026-01-01T00:00:01Z' });
      const res = await timedOut(child);
      expect(res.content).toContain(
        'finished 2 tool calls (1 ok); the last was files write (error).',
      );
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

  const completed = (childTaskId: string) =>
    collect({
      ...{ userId, taskId: ulid(), senderAgentId: leadId, messageId: ulid(), childTaskId },
      ...{ recipientAgentId: workerId, outcome: 'completed' },
    });

  it(
    'a completed child with no reply is no_report with its own progress and the time of its last tool call (#1428)',
    async () => {
      const child = ulid();
      await outcome(userId, child, 'ok', 'read');
      await outcome(userId, child, 'ok', 'edit');
      await outcome(otherUserId, child, 'ok', 'delete');
      const res = await completed(child);
      expect(res.isError).toBe(true);
      expect(res.content).toMatch(
        new RegExp(
          `^@worker ended the delegated task without a final answer \\(status: no_report; task ${child}; ` +
            'it finished 2 tool calls \\(2 ok\\); the last was files edit \\(ok\\) at ' +
            '\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z\\)\\. Its own words and results are not returned\\.$',
        ),
      );
      expect((await completed(ulid())).content).toContain('no finished tool call is recorded');
    },
    TIMEOUT_MS,
  );
});
