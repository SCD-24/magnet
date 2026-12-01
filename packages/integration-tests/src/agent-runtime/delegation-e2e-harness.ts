/*
 * Plumbing of the delegation E2E (delegation.e2e.db.test.ts): a Temporal test environment that
 * serves the real `taskWorkflow` with the real DB-backed prepareDelegation / collectDelegationResult
 * activities (stub Policy Guard, scripted model step), the coordinator's registry view, and the
 * delegation-specific row queries. Never imported by production code (excluded from the build).
 */
import { fileURLToPath } from 'node:url';
import { withUserContext } from '@magnet/db';
import {
  AGENT_RUNTIME_QUEUE,
  AGENT_WORKER_QUEUE,
  APPROVAL_RESOLVED_SIGNAL,
  workflowIdFor,
} from '@magnet/runtime-contracts';
import type { DelegateCall, StepResult, WorkerActivities } from '@magnet/runtime-contracts';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import type { Worker } from '@temporalio/worker';
import type pg from 'pg';
import { monotonicFactory, ulid } from 'ulid';
import { timeSkippingOptions } from '../../../../services/agent-runtime/src/__fixtures__/temporal.js';
import {
  countExecutions,
  createRegistryAgents,
  repliesWith,
} from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import type {
  E2eTemporal,
  GuardStub,
  RuntimeRecord,
  StartRecord,
  StepScript,
} from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import { delegationActivities } from '../../../../services/agent-runtime/src/delegation-context.js';
import type { ChannelTaskInput } from '../../../../services/agent-runtime/src/delivery-types.js';
import { createRuntimeActivities } from '../../../../services/agent-runtime/src/activities.js';
import type { WorkflowStarter } from '../../../../services/agent-runtime/src/routing.js';
import { threadTurnActivities } from '../../../../services/agent-runtime/src/thread-turn.js';
import type { AgentFixture, E2ePools } from './agent-message-e2e-db-harness.js';

const WORKFLOWS_PATH = fileURLToPath(
  new URL('../../../../services/agent-runtime/src/workflows/task-workflow.ts', import.meta.url),
);

const EMPTY_STATE = { messages: [], pending: [] };

/** The pools the delegation activities run on. */
type DelegationPools = Pick<E2ePools, 'admin' | 'runtime'>;

/** The agent that may delegate outside rooms, and the agents it may delegate to. */
export interface Coordinator {
  agent: AgentFixture;
  canDelegateTo: AgentFixture[];
}

/** The registry view with the coordinator's `canDelegateTo` (the fixtures carry no definitions). */
function coordinatorRegistry(pools: DelegationPools, coordinator: Coordinator) {
  const registry = createRegistryAgents(pools.admin);
  const getAgent = async (req: { userId: string; agentId: string }) => {
    const agent = await registry.getAgent(req);
    return {
      id: agent.id,
      definitionVersion: agent.definitionVersion,
      handle: agent.handle,
      ...(req.agentId === coordinator.agent.id
        ? { canDelegateTo: coordinator.canDelegateTo.map((a) => a.id) }
        : {}),
    };
  };
  return { registry, getAgent };
}

/** The task whose turn {@link offeredTools} builds. */
export interface TurnOf {
  userId: string;
  agentId: string;
  threadId: string;
  taskId: string;
}

/**
 * The model names of the tools the real buildContext activity offers a task's turn (empty
 * transcript and no catalog tools; messaging wired with the given Guard stub).
 * @param pools - the suite's pools.
 * @param guard - the Policy Guard stub.
 * @param coordinator - the agent with delegation targets outside rooms.
 * @param turn - the task.
 */
export async function offeredTools(
  pools: DelegationPools,
  guard: GuardStub,
  coordinator: Coordinator,
  turn: TurnOf,
): Promise<string[]> {
  const { registry, getAgent } = coordinatorRegistry(pools, coordinator);
  const activities = createRuntimeActivities({
    pool: pools.runtime,
    memory: { buildContext: () => Promise.resolve({ turns: [], memoryItems: [] }) },
    agents: {
      getAgent: async (r) => ({
        instructions: 'e2e',
        modelClass: 'triage',
        ...(await getAgent(r)),
      }),
      resolveHandle: (r) => registry.resolveHandle(r),
    },
    guard,
  });
  const out = await activities.buildContext(turn);
  return out.tools.map((t) => t.modelName);
}

/** A delegate_task call the worker would hand to the workflow. */
export function delegateCall(recipient: string, task: string): DelegateCall {
  const requestId = ulid();
  return { toolUseId: `tu-${requestId}`, requestId, input: { recipient: `@${recipient}`, task } };
}

/** Step that delegates `calls` on its first run, then replies when resumed with their results. */
export const delegatesThenReplies =
  (calls: DelegateCall[], reply: StepScript): StepScript =>
  (input): Promise<StepResult> =>
    input.resume === undefined
      ? Promise.resolve({
          kind: 'delegations',
          ...{ calls, messageCalls: [], approvalIds: [], state: EMPTY_STATE },
        })
      : reply(input);

/**
 * Step that replies with `text`, writing the agent.reply event as the worker's step does (the
 * delegation result is read from it).
 * @param admin - the admin pool.
 * @param text - the reply text.
 */
export const answers =
  (admin: pg.Pool, text: string): StepScript =>
  async ({ taskId, userId, agentId, threadId }): Promise<StepResult> => {
    const id = ulid();
    const payload = JSON.stringify({ taskId, threadId, agentId, text });
    await withUserContext(admin, userId, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, $2, $3, 'agent.reply', $4, now(), $5, 'agent-worker', 'untrusted')`,
        [id, agentId, taskId, payload, userId],
      ),
    );
    return { kind: 'replied', replyEventId: id };
  };

/**
 * Start Temporal with the real delegation and thread-turn activities (the Policy Guard is the
 * given stub, the coordinator's `canDelegateTo` is given since the registry fixtures carry no
 * definitions).
 * @param pools - the suite's pools.
 * @param guard - the Policy Guard stub the prepareDelegation activity asks.
 * @param coordinator - the agent that may delegate, and the agents it may delegate to.
 */
export async function startDelegationTemporal(
  pools: DelegationPools,
  guard: GuardStub,
  coordinator: Coordinator,
): Promise<E2eTemporal> {
  const testing = await import('@temporalio/testing');
  const workerMod = await import('@temporalio/worker');
  const env = await testing.TestWorkflowEnvironment.createTimeSkipping(timeSkippingOptions());
  const record: RuntimeRecord = {
    ...{ sends: [], steps: [], statuses: [], events: [] },
    ...{ starts: [], rejectedStarts: [] },
  };
  let script: StepScript = repliesWith();
  const { registry, getAgent } = coordinatorRegistry(pools, coordinator);
  const delegations = delegationActivities({
    getAgent,
    messaging: { pool: pools.runtime, guard, newId: monotonicFactory(), agents: registry },
  });
  const runtimeActs = {
    ...delegations,
    ...threadTurnActivities({ pool: pools.runtime }),
    setTaskStatus: (i: { taskId: string; status: string }) => {
      record.statuses.push({ taskId: i.taskId, status: i.status });
      return Promise.resolve();
    },
    buildContext: () =>
      Promise.resolve({
        context: { turns: [], memoryItems: [] },
        instructions: 'e2e',
        modelClass: 'triage',
        tools: [],
        definitionVersion: '1',
      }),
    appendTaskEvent: (i: { taskId: string; type: string }) => {
      record.events.push({ taskId: i.taskId, type: i.type });
      return Promise.resolve({ eventId: ulid() });
    },
  };
  const workerActs: WorkerActivities = {
    runAgentStep: (input) => {
      record.steps.push(input);
      return script(input);
    },
  };
  const create = (taskQueue: string, activities: object): Promise<Worker> =>
    workerMod.Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowsPath: WORKFLOWS_PATH,
      activities,
    });
  const workers = await Promise.all([
    create(AGENT_RUNTIME_QUEUE, runtimeActs),
    create(AGENT_WORKER_QUEUE, workerActs),
  ]);
  const running = Promise.all(workers.map((w) => w.run()));
  const temporal: WorkflowStarter = {
    workflow: {
      start: (name, o) => {
        const input: ChannelTaskInput = o.args[0];
        const attempt: StartRecord = {
          ...{ workflowId: o.workflowId, taskId: input.taskId },
          ...{ userId: input.userId, ownerAgentId: input.ownerAgentId },
        };
        return env.client.workflow.start(name, o).then(
          (started) => {
            record.starts.push(attempt);
            return started;
          },
          (error: unknown) => {
            if (error instanceof WorkflowExecutionAlreadyStartedError) {
              record.rejectedStarts.push(attempt);
            }
            throw error;
          },
        );
      },
    },
  };
  const handle = (taskId: string) => env.client.workflow.getHandle(workflowIdFor(taskId));
  return {
    env,
    temporal,
    record,
    setStep: (s) => void (script = s),
    resolveApproval: (taskId, approvalId, approved) =>
      handle(taskId).signal(APPROVAL_RESOLVED_SIGNAL, { approvalId, approved }),
    result: (taskId) => handle(taskId).result(),
    countExecutions: (taskId) => countExecutions(env, taskId),
    async close() {
      workers.forEach((w) => w.shutdown());
      await running;
      await env.teardown();
    },
  };
}

/** A runtime.agent_message row as the delegation E2E asserts it. */
export interface DelegationMessageRow {
  id: string;
  kind: string;
  sender_agent_id: string;
  recipient_agent_id: string;
  thread_id: string;
  in_reply_to: string | null;
  sender_task_id: string;
}

/** A child task row of a delegation. */
export interface ChildTaskRow {
  id: string;
  owner_agent_id: string;
  parent_task_id: string | null;
  delegation_depth: number;
  requested_by: string;
  correlation_id: string | null;
}

/** The user's agent_message rows with their kind, oldest first. */
export async function delegationMessages(
  pool: pg.Pool,
  userId: string,
): Promise<DelegationMessageRow[]> {
  const res = await withUserContext(pool, userId, (c) =>
    c.query<DelegationMessageRow>(
      `SELECT id, kind, sender_agent_id, recipient_agent_id, thread_id, in_reply_to, sender_task_id
         FROM runtime.agent_message WHERE user_id = $1 ORDER BY id`,
      [userId],
    ),
  );
  return res.rows;
}

/** The tasks whose parent is `parentTaskId`, oldest first. */
export async function childTasksOf(
  pool: pg.Pool,
  userId: string,
  parentTaskId: string,
): Promise<ChildTaskRow[]> {
  const res = await withUserContext(pool, userId, (c) =>
    c.query<ChildTaskRow>(
      `SELECT id, owner_agent_id, parent_task_id, delegation_depth, requested_by, correlation_id
         FROM runtime.task WHERE user_id = $1 AND parent_task_id = $2 ORDER BY id`,
      [userId, parentTaskId],
    ),
  );
  return res.rows;
}
