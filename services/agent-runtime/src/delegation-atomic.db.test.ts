import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type { PrepareDelegationInput } from '@magnet/runtime-contracts';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prepareDelegation } from './delegation.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const INSERT_TASK = /INSERT INTO runtime\.task/;

/** A runtime_service pool; when `failTaskInserts`, every runtime.task insert on it fails. */
function runtimePool(failTaskInserts: boolean): pg.Pool {
  const pool = new pg.Pool({ connectionString: DATABASE_URL });
  pool.on('connect', (c) => {
    void c.query('SET ROLE runtime_service');
    if (!failTaskInserts) return;
    const query = c.query.bind(c) as (...args: unknown[]) => Promise<unknown>;
    c.query = ((...args: unknown[]) =>
      typeof args[0] === 'string' && INSERT_TASK.test(args[0])
        ? Promise.reject(new Error('task insert failed'))
        : query(...args)) as typeof c.query;
  });
  return pool;
}

describe.skipIf(!DATABASE_URL)('delegation row, event and child task commit together', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = runtimePool(false);
  const failing = runtimePool(true);
  const [userId, leadId, workerId, parentTaskId] = [ulid(), ulid(), ulid(), ulid()];
  const agents = {
    resolveHandle: () => Promise.resolve({ id: workerId }),
    getAgent: ({ agentId }: { agentId: string }) =>
      Promise.resolve(
        agentId === leadId
          ? { handle: 'lead', canDelegateTo: [workerId], definitionVersion: '1' }
          : { handle: 'worker', definitionVersion: '1' },
      ),
  };
  const allow = () =>
    Promise.resolve({ outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome);
  const prepareOn = (pool: pg.Pool, newId: () => string = ulid) =>
    prepareDelegation({ pool, agents, guard: { proposeAction: allow }, newId });
  const requestOf = (requestId: string): PrepareDelegationInput => ({
    ...{ userId, taskId: parentTaskId, senderAgentId: leadId, definitionVersion: '1' },
    ...{ requestId, threadId: ulid(), input: { recipient: '@worker', task: 'check the totals' } },
  });

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `dlga-${userId}`,
      ]);
      for (const id of [leadId, workerId]) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [id, userId],
        );
      }
    });
    await withUserContext(runtime, userId, (c) =>
      c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, goal, status, workflow_id, user_id, mode,
           delegation_depth, source_event_id, requested_by, hop, correlation_id)
         VALUES ($1, $2, 'coordinate', 'running', $3, $4, 'normal', 0, $5, 'user', 0, NULL)`,
        [parentTaskId, leadId, `wf-${parentTaskId}`, userId, ulid()],
      ),
    );
  }, TIMEOUT_MS);

  afterAll(async () => {
    await Promise.all([runtime.end(), failing.end(), admin.end()]);
  });

  const query = <R extends pg.QueryResultRow>(sql: string, params: unknown[]) =>
    withUserContext(admin, userId, async (c) => (await c.query<R>(sql, params)).rows);

  /** The delegation rows and agent.message events written under the request id. */
  const writtenFor = async (requestId: string) => ({
    messages: await query<{ id: string }>(
      'SELECT id FROM runtime.agent_message WHERE sender_agent_id = $1 AND idempotency_key = $2',
      [leadId, requestId],
    ),
    events: await query<{ id: string }>(
      `SELECT id FROM event_log.event WHERE type = 'agent.message' AND payload->>'idempotencyKey' = $1`,
      [requestId],
    ),
  });

  it(
    'leaves no delegation row or event when the child task insert fails; a retry redoes it all',
    async () => {
      const requestId = ulid();
      await expect(prepareOn(failing)(requestOf(requestId))).rejects.toThrow('task insert failed');
      expect(await writtenFor(requestId)).toEqual({ messages: [], events: [] });
      const retried = await prepareOn(runtime)(requestOf(requestId));
      if (retried.status !== 'delegated') throw new Error(JSON.stringify(retried));
      const written = await writtenFor(requestId);
      expect(written.messages).toEqual([{ id: retried.messageId }]);
      expect(written.events).toEqual([{ id: retried.childInput.sourceEventId }]);
      const [child] = await query<{ parent_task_id: string }>(
        'SELECT parent_task_id FROM runtime.task WHERE id = $1',
        [retried.childTaskId],
      );
      expect(child).toEqual({ parent_task_id: parentTaskId });
    },
    TIMEOUT_MS,
  );

  it(
    "never adopts a task another path created for the delegation event's key",
    async () => {
      // The delegation's message and event ids are the first two ids it draws; a plain wake task
      // (no parent, depth 0) already holds the key of each, as an older runtime would create.
      const preset = [ulid(), ulid()];
      const queue = [...preset];
      const newId = () => queue.shift() ?? ulid();
      for (const sourceEventId of preset) {
        await withUserContext(runtime, userId, (c) =>
          c.query(
            `INSERT INTO runtime.task (id, owner_agent_id, goal, status, workflow_id, user_id, mode,
               delegation_depth, source_event_id, requested_by, hop, correlation_id)
             VALUES ($1, $2, 'wake', 'queued', $3, $4, 'normal', 0, $5, $6, 1, NULL)`,
            [ulid(), workerId, `wf-${ulid()}`, userId, sourceEventId, `agent:${leadId}`],
          ),
        );
      }
      const requestId = ulid();
      expect(await prepareOn(runtime, newId)(requestOf(requestId))).toEqual({
        status: 'rejected',
        error: 'delegation could not be started',
      });
      expect(await writtenFor(requestId)).toEqual({ messages: [], events: [] });
      const tasks = await query<{ parent_task_id: string | null; delegation_depth: number }>(
        'SELECT parent_task_id, delegation_depth FROM runtime.task WHERE source_event_id = ANY($1)',
        [preset],
      );
      expect(tasks).toEqual([
        { parent_task_id: null, delegation_depth: 0 },
        { parent_task_id: null, delegation_depth: 0 },
      ]);
    },
    TIMEOUT_MS,
  );
});
