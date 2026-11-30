import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type { PrepareSubAgentInput, PrepareSubAgentResult } from '@magnet/runtime-contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { monotonicFactory } from 'ulid';
import { prepareSubAgent } from './sub-agent.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

// rowsOf() reads sub-agents in id order. A plain ulid() is random inside one millisecond, so two
// sub-agents spawned in the same ms can sort the wrong way round. One monotonic factory keeps the
// ids in the order the sub-agents were created (newId below uses it too).
const ulid = monotonicFactory();
/** The total the tests run under (SUB_AGENT_MAX_TOTAL). */
const TOTAL = 3;
const TOTAL_REACHED =
  'this task has reached its total number of sub-agents and cannot spawn more; do not retry, finish the remaining work yourself';
const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;
const END_ONE = `UPDATE runtime.sub_agent SET status = $2, ended_at = now()
  WHERE id = $1 AND status = 'running'`;

type Started = Extract<PrepareSubAgentResult, { status: 'started' }>;

describe.skipIf(!DATABASE_URL)('sub-agent total per root task against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const prepare = prepareSubAgent({
    pool: runtime,
    agents: {
      getAgent: vi.fn(() =>
        Promise.resolve({
          tools: [{ toolId: 'web', version: 1, actions: ['read', 'search'] }],
          definitionVersion: '1',
        }),
      ),
    },
    guard: { proposeAction: vi.fn(() => Promise.resolve(ALLOW)) },
    newId: ulid,
    limits: { maxConcurrent: 20, maxDepth: 2, maxTotal: TOTAL },
  });

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `subtotal-${userId}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agentId,
        userId,
      ]);
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  /** A user's running task of the agent, as the runtime writes one. */
  const rootTask = async (): Promise<string> => {
    const id = ulid();
    await withUserContext(runtime, userId, (c) =>
      c.query(
        `INSERT INTO runtime.task
           (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
            source_event_id, requested_by, hop, correlation_id)
         VALUES ($1, $2, 'Respond to a message', 'running', $3, $4, 'normal', 0, $5, 'user', 0, NULL)`,
        [id, agentId, `task-${id}`, userId, ulid()],
      ),
    );
    return id;
  };

  /** The spawn_subagent call of `taskId` under request `requestId`. */
  const request = (taskId: string, requestId: string): PrepareSubAgentInput => ({
    ...{ userId, taskId, parentAgentId: agentId, definitionVersion: '1', requestId },
    input: {
      ...{ name: 'researcher', brief: 'do the work' },
      ...{ tools: [{ tool_id: 'web', actions: ['read'] }], skills: [] },
    },
  });

  const spawn = async (taskId: string, requestId = ulid()): Promise<Started> => {
    const res = await prepare(request(taskId, requestId));
    if (res.status !== 'started') throw new Error(`not started: ${JSON.stringify(res)}`);
    return res;
  };

  const end = (subAgentId: string, status: string) =>
    withUserContext(runtime, userId, (c) => c.query(END_ONE, [subAgentId, status]));

  /** The sub-agent rows under `root`: their statuses, depths and root, oldest first. */
  const rowsOf = (root: string) =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query<{ status: string; depth: number }>(
        'SELECT status, depth FROM runtime.sub_agent WHERE root_task_id = $1 ORDER BY id',
        [root],
      );
      return r.rows;
    });

  it(
    'refuses a new spawn at the total: ended and nested sub-agents count, a retry does not',
    async () => {
      const root = await rootTask();
      const first = await spawn(root);
      const nested = await spawn(first.childTaskId);
      await end(nested.subAgentId, 'completed');
      await end(first.subAgentId, 'failed');
      const lastRequest = ulid();
      const last = await spawn(root, lastRequest);
      await end(last.subAgentId, 'cancelled');
      expect(await rowsOf(root)).toEqual([
        { status: 'failed', depth: 1 },
        { status: 'completed', depth: 2 },
        { status: 'cancelled', depth: 1 },
      ]);

      const refused = { status: 'rejected', error: TOTAL_REACHED };
      expect(await prepare(request(root, ulid()))).toEqual(refused);
      // The nested spawner's own task has one sub-agent; the total is its root's.
      expect(await prepare(request(first.childTaskId, ulid()))).toEqual(refused);
      // The request that created the last sub-agent, retried: the same sub-agent, not a refusal.
      expect(await prepare(request(root, lastRequest))).toMatchObject({
        status: 'started',
        subAgentId: last.subAgentId,
        childTaskId: last.childTaskId,
      });
      expect(await rowsOf(root)).toHaveLength(TOTAL);
    },
    TIMEOUT_MS,
  );

  it(
    'counts each root task on its own',
    async () => {
      const full = await rootTask();
      for (let i = 0; i < TOTAL; i += 1) await spawn(full);
      expect(await prepare(request(full, ulid()))).toMatchObject({ status: 'rejected' });
      const other = await rootTask();
      expect(await prepare(request(other, ulid()))).toMatchObject({ status: 'started' });
    },
    TIMEOUT_MS,
  );
});
