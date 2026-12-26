import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { createDelegatedTask, wakeAgent } from './agent-wake.js';
import type { AgentWake } from './agent-wake.js';
import { handleKeepAwakeCheck } from './keep-awake-check-subscriber.js';
import { handleProgramsRestored } from './programs-restored-subscriber.js';
import { createTask } from './routing.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { prepareSubAgent } from './sub-agent.js';
import { handleWakeFired } from './wake-fired-subscriber.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;

describe.skipIf(!DATABASE_URL)('runtime.task.unattended (postgres)', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const threadId = ulid();

  const deps = {
    pool: runtime,
    agents: { getAgent: vi.fn(() => Promise.resolve({ id: agentId, definitionVersion: '1' })) },
    temporal: { workflow: { start: vi.fn(() => Promise.resolve({})) } },
    logger: createLogger('test', 'silent'),
    newId: ulid,
  } as unknown as RoutingDeps;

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
    limits: { maxConcurrent: 20, maxDepth: 2, maxTotal: 20 },
  });

  const rowOf = (): EventRow => ({ id: ulid(), user_id: userId, payload: {} });

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `unattended-${userId}`,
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

  const taskWith = async (unattended: boolean): Promise<string> => {
    const id = ulid();
    await withUserContext(runtime, userId, (c) =>
      c.query(
        `INSERT INTO runtime.task
           (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
            source_event_id, requested_by, hop, correlation_id, unattended)
         VALUES ($1, $2, 'parent', 'running', $3, $4, 'normal', 0, $5, 'user', 0, NULL, $6)`,
        [id, agentId, `task-${id}`, userId, ulid(), unattended],
      ),
    );
    const created = { taskId: id, ownerAgentId: agentId, threadId };
    await withUserContext(admin, userId, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, $2, 'task.created', $3, now(), $4, 'agent-runtime', 'system')`,
        [ulid(), id, JSON.stringify(created), userId],
      ),
    );
    return id;
  };

  const routineTask = async (): Promise<string> => {
    const id = await taskWith(false);
    await withUserContext(admin, userId, (c) =>
      c.query('UPDATE runtime.task SET routine_id = $2 WHERE id = $1', [id, ulid()]),
    );
    return id;
  };

  const unattendedOfEvent = (eventId: string): Promise<boolean | undefined> =>
    withUserContext(runtime, userId, async (c) => {
      const res = await c.query<{ unattended: boolean }>(
        'SELECT unattended FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2',
        [eventId, agentId],
      );
      return res.rows[0]?.unattended;
    });

  const originOfTask = (id: string): Promise<string | null | undefined> =>
    withUserContext(runtime, userId, async (c) => {
      const res = await c.query<{ origin_routine_id: string | null }>(
        'SELECT origin_routine_id FROM runtime.task WHERE id = $1',
        [id],
      );
      return res.rows[0]?.origin_routine_id;
    });

  const routineOf = (id: string): Promise<string | undefined> =>
    withUserContext(runtime, userId, async (c) => {
      const res = await c.query<{ routine_id: string | null }>(
        'SELECT routine_id FROM runtime.task WHERE id = $1',
        [id],
      );
      return res.rows[0]?.routine_id ?? undefined;
    });

  const unattendedOfTask = (id: string): Promise<boolean | undefined> =>
    withUserContext(runtime, userId, async (c) => {
      const res = await c.query<{ unattended: boolean }>(
        'SELECT unattended FROM runtime.task WHERE id = $1',
        [id],
      );
      return res.rows[0]?.unattended;
    });

  const delegateFrom = async (parentTaskId: string): Promise<string | undefined> =>
    withUserContext(runtime, userId, (c) =>
      createDelegatedTask(c, deps, {
        ...{ row: rowOf(), senderAgentId: agentId, recipientAgentId: agentId, parentTaskId },
        ...{ delegationDepth: 1, hop: 1, correlationId: ulid(), threadId: ulid() },
        definitionVersion: 1,
      }),
    );

  const subAgentFrom = async (taskId: string): Promise<string> => {
    const res = await prepare({
      ...{ userId, taskId, parentAgentId: agentId, definitionVersion: '1', requestId: ulid() },
      input: {
        ...{ name: 'researcher', brief: 'do the work' },
        ...{ tools: [{ tool_id: 'web', actions: ['read'] }], skills: [] },
      },
    });
    if (res.status !== 'started') throw new Error(`not started: ${JSON.stringify(res)}`);
    return res.childTaskId;
  };

  it(
    'a user message task is attended',
    async () => {
      const row = rowOf();
      await createTask(deps, row, { threadId: ulid(), text: 'hi', mentions: [] }, agentId);
      expect(await unattendedOfEvent(row.id)).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    'a wake-fired task is unattended',
    async () => {
      const parent = await taskWith(false);
      const row = { ...rowOf(), payload: wakePayload(parent) };
      await handleWakeFired(deps, row);
      expect(await unattendedOfEvent(row.id)).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    'a restart-continuation task is unattended',
    async () => {
      const parent = await taskWith(false);
      const payload = {
        ...{ vm_id: ulid(), agent_id: agentId, restored: ['web'], failed: [] },
        previous_task_id: parent,
      };
      const row = { ...rowOf(), payload };
      await handleProgramsRestored(deps, row);
      expect(await unattendedOfEvent(row.id)).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    'a keep-awake check task is unattended',
    async () => {
      const parent = await taskWith(false);
      const payload = {
        ...{ vm_id: ulid(), agent_id: agentId, name: 'sync', check_at: 1_800_000_000 },
        task_id: parent,
      };
      const row = { ...rowOf(), payload };
      await handleKeepAwakeCheck(deps, row);
      expect(await unattendedOfEvent(row.id)).toBe(true);
    },
    TIMEOUT_MS,
  );

  const checkFrom = async (parent: string): Promise<string> => {
    const payload = {
      ...{ vm_id: ulid(), agent_id: agentId, name: 'sync', check_at: 1_800_000_000 },
      task_id: parent,
    };
    const row = { ...rowOf(), payload };
    await handleKeepAwakeCheck(deps, row);
    return withUserContext(runtime, userId, async (c) => {
      const res = await c.query<{ id: string }>(
        'SELECT id FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2',
        [row.id, agentId],
      );
      return res.rows[0]?.id ?? '';
    });
  };

  it(
    'a keep-awake check of a routine run stores the routine as its origin, and so does the next check',
    async () => {
      const parent = await routineTask();
      const routine = await routineOf(parent);
      expect(routine).toBeDefined();
      const check = await checkFrom(parent);
      expect(await originOfTask(check)).toBe(routine);
      expect(await originOfTask(await checkFrom(check))).toBe(routine);
    },
    TIMEOUT_MS,
  );

  it(
    'a keep-awake check of a task with no routine stores no origin and stays unattended',
    async () => {
      const check = await checkFrom(await taskWith(false));
      expect(await originOfTask(check)).toBeNull();
      expect(await unattendedOfTask(check)).toBe(true);
    },
    TIMEOUT_MS,
  );

  const wakeFrom = async (senderTaskId: string): Promise<boolean | undefined> => {
    const row = rowOf();
    const wake: AgentWake = {
      ...{ via: 'message', row, senderAgentId: agentId, recipientAgentId: agentId, hop: 1 },
      ...{ senderTaskId, correlationId: ulid(), threadId: ulid(), text: 'resume it', taint: [] },
      wakeCap: { limit: 50, dropped: {} as NonNullable<AgentWake['wakeCap']>['dropped'] },
    };
    await wakeAgent(deps, wake);
    return unattendedOfEvent(row.id);
  };

  const startedUnattended = (): unknown => {
    const calls = (deps.temporal.workflow.start as ReturnType<typeof vi.fn>).mock.calls;
    return (calls.at(-1) as unknown as [string, { args: [{ unattended?: boolean }] }])[1].args[0]
      .unattended;
  };

  it(
    'an agent-message wake inherits unattended from the sender task, a routine run included',
    async () => {
      expect(await wakeFrom(await taskWith(true))).toBe(true);
      expect(startedUnattended()).toBe(true);
      expect(await wakeFrom(await routineTask())).toBe(true);
      expect(startedUnattended()).toBe(true);
      expect(await wakeFrom(await taskWith(false))).toBe(false);
      expect(startedUnattended()).toBeUndefined();
    },
    TIMEOUT_MS,
  );

  it(
    'an agent-message wake from a sender task with no row is unattended (fail closed)',
    async () => {
      expect(await wakeFrom(ulid())).toBe(true);
      expect(startedUnattended()).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    'a delegated child inherits unattended from its parent task',
    async () => {
      const onChild = await delegateFrom(await taskWith(true));
      const offChild = await delegateFrom(await taskWith(false));
      expect(await unattendedOfTask(onChild ?? '')).toBe(true);
      expect(await unattendedOfTask(offChild ?? '')).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    'a sub-agent child inherits unattended from its parent task',
    async () => {
      const onChild = await subAgentFrom(await taskWith(true));
      const offChild = await subAgentFrom(await taskWith(false));
      expect(await unattendedOfTask(onChild)).toBe(true);
      expect(await unattendedOfTask(offChild)).toBe(false);
    },
    TIMEOUT_MS,
  );

  function wakePayload(taskId: string) {
    return {
      ...{ wakeId: ulid(), vmId: ulid(), agentId, taskId },
      ...{ kind: 'timer', reason: 'timeout', firedAt: 1_800_000_000, note: 'check in' },
    };
  }

  it(
    'a child, a sub-agent child and a wake of a routine run store the routine as their origin (#860 M1)',
    async () => {
      const parent = await routineTask();
      const routine = await routineOf(parent);
      expect(routine).toBeDefined();
      const child = await delegateFrom(parent);
      const sub = await subAgentFrom(parent);
      const wakeRow = rowOf();
      await wakeAgent(deps, {
        ...{ via: 'message', row: wakeRow, senderAgentId: agentId, recipientAgentId: agentId },
        ...{ hop: 1, senderTaskId: parent, correlationId: ulid(), threadId: ulid() },
        ...{ text: 'resume it', taint: [] },
        wakeCap: { limit: 50, dropped: {} as NonNullable<AgentWake['wakeCap']>['dropped'] },
      });
      const woken = await withUserContext(runtime, userId, async (c) => {
        const res = await c.query<{ id: string }>(
          'SELECT id FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2',
          [wakeRow.id, agentId],
        );
        return res.rows[0]?.id ?? '';
      });
      expect(await originOfTask(child ?? '')).toBe(routine);
      expect(await originOfTask(sub)).toBe(routine);
      expect(await originOfTask(woken)).toBe(routine);
      expect(await originOfTask((await delegateFrom(child ?? '')) ?? '')).toBe(routine);
    },
    TIMEOUT_MS,
  );

  it(
    'a child of a task with no routine stores no origin',
    async () => {
      const parent = await taskWith(true);
      const child = await delegateFrom(parent);
      expect(await originOfTask(child ?? '')).toBeNull();
      expect(await originOfTask(await subAgentFrom(parent))).toBeNull();
    },
    TIMEOUT_MS,
  );
});
