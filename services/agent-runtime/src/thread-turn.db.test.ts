import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { threadTurnActivities } from './thread-turn.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const UNFINISHED = [
  'queued',
  'running',
  'awaiting_approval',
  'awaiting_control',
  'awaiting_delegations',
];
const FINISHED = ['done', 'failed', 'cancelled'];

interface Seed {
  id?: string;
  agentId: string;
  threadId: string;
  status?: string;
  requestedBy?: string;
  routineId?: string;
  parentTaskId?: string;
  side?: boolean;
}

describe.skipIf(!DATABASE_URL)('mustWaitForTurn against postgres', () => {
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const acts = threadTurnActivities({ pool: runtime });
  const userId = ulid();

  /** A task row plus the task.created event routing.ts writes for it. */
  const seedTask = (seed: Seed): Promise<string> => {
    const id = seed.id ?? ulid();
    return withUserContext(runtime, userId, async (c) => {
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, goal, status, workflow_id, user_id, mode,
           delegation_depth, source_event_id, requested_by, hop, correlation_id, routine_id, parent_task_id)
         VALUES ($1, $2, 'g', $3, $4, $5, 'normal', 0, $6, $7, 0, $8, $9, $10)`,
        [
          ...[id, seed.agentId, seed.status ?? 'running', `wf-${id}`, userId, ulid()],
          ...[
            seed.requestedBy ?? 'user',
            ulid(),
            seed.routineId ?? null,
            seed.parentTaskId ?? null,
          ],
        ],
      );
      const owner = { taskId: id, ownerAgentId: seed.agentId };
      const body = { ...owner, threadId: seed.threadId, side: seed.side };
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, $2, 'task.created', $3, now(), $4, 'agent-runtime', 'system')`,
        [ulid(), id, JSON.stringify(body), userId],
      );
      return id;
    });
  };

  /** An earlier task `earlier` (overriding the same-agent same-thread running user task) and a later user task T. */
  const waitsWith = async (earlier: Partial<Seed>, later: Partial<Seed> = {}): Promise<boolean> => {
    const base = { agentId: ulid(), threadId: ulid() };
    await seedTask({ ...base, ...earlier });
    const taskId = await seedTask({ ...base, ...later });
    return acts.mustWaitForTurn({ userId, taskId });
  };

  afterAll(async () => {
    await runtime.end();
  });

  it.each(UNFINISHED)(
    'says wait for an earlier user task that is %s',
    async (status) => {
      expect(await waitsWith({ status })).toBe(true);
    },
    TIMEOUT_MS,
  );

  it.each(FINISHED)(
    'says go when the earlier task is %s',
    async (status) => {
      expect(await waitsWith({ status })).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    'says go when the earlier task belongs to another agent',
    async () => {
      expect(await waitsWith({ agentId: ulid() })).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    'says go when the earlier task is in another thread',
    async () => {
      expect(await waitsWith({ threadId: ulid() })).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    'says go when the other task is later, not earlier',
    async () => {
      const base = { agentId: ulid(), threadId: ulid() };
      const taskId = await seedTask(base);
      await seedTask(base);
      expect(await acts.mustWaitForTurn({ userId, taskId })).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    'says go when the earlier task is not user-started',
    async () => {
      expect(await waitsWith({ requestedBy: 'agent' })).toBe(false);
      expect(await waitsWith({ routineId: ulid() })).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    'neither holds back a later task nor waits when it is a side question',
    async () => {
      expect(await waitsWith({ side: true })).toBe(false);
      expect(await waitsWith({}, { side: true })).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    'says go for a task that is not itself a user-started root task',
    async () => {
      expect(await waitsWith({}, { requestedBy: 'agent' })).toBe(false);
      expect(await waitsWith({}, { routineId: ulid() })).toBe(false);
      expect(await waitsWith({}, { parentTaskId: ulid() })).toBe(false);
    },
    TIMEOUT_MS,
  );
});
