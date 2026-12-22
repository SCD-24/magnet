import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import { WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy } from '@temporalio/client';
import {
  AGENT_RUNTIME_QUEUE,
  EVENT_TYPES,
  TASK_WORKFLOW_NAME,
  workflowIdFor,
} from '@magnet/runtime-contracts';
import type {
  AgentMessageDroppedPayload,
  AgentMessageLimits,
  MessageReceivedPayload,
  TaskCreatedPayload,
  WorkItemWakeLimits,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { logCapped } from './agent-message-dropped.js';
import type { GuardClient } from './agent-message-guard.js';
import { attachmentsInput, goalOfMessage, userTextOfMessage } from './attachment-chain.js';
import type { WakeRetryLimits } from './config.js';
import type { ChannelTaskInput } from './delivery-types.js';
import type { AlertRecorder } from './guard-error.js';
import { lineageOf } from './run-id.js';
import type { RunOrigin } from './run-id.js';
import { SELECT_TASK, insertTask, markWorkItem, refused, withParent } from './routing-task-sql.js';
import type { Refusal } from './routing-task-sql.js';
import { versionOrSkipped, type MissingActiveVersionError } from './routing-version.js';

export interface EventRow {
  id: string;
  user_id: string;
  payload: unknown;
}

export interface AgentsClient {
  getAgent(req: { userId: string; agentId: string }): Promise<{
    id: string;
    definitionVersion?: string;
    handle?: string;
    canDelegateTo?: string[];
    tools?: { toolId: string }[];
  }>;
  resolveHandle(req: { userId: string; handle: string }): Promise<{ id: string }>;
  getDefaultAgent(req: { userId: string }): Promise<{ id: string }>;
}

export interface VersionLookup {
  getAgent(req: { userId: string; agentId: string }): Promise<{ definitionVersion?: string }>;
}

export interface WorkflowStarter {
  workflow: {
    start(
      name: string,
      options: {
        taskQueue: string;
        workflowId: string;
        args: [ChannelTaskInput];
        workflowIdReusePolicy?: WorkflowIdReusePolicy;
      },
    ): Promise<unknown>;
    getHandle?(workflowId: string): {
      signal(name: string, arg: unknown): Promise<void>;
      cancel?(): Promise<unknown>;
    };
  };
}

export interface RoutingDeps {
  pool: pg.Pool;
  agents: AgentsClient;
  temporal: WorkflowStarter;
  logger: Logger;
  newId: () => string;
  agentMessageLimits?: AgentMessageLimits;
  roomMaxWakes?: number;
  guard?: GuardClient;
  wakeRetry?: WakeRetryLimits;
  alerts?: AlertRecorder;
  now?: () => number;
  workItemWakeLimits?: WorkItemWakeLimits;
  workItemWakesEnabled?: boolean;
  onMissingVersion?: (row: EventRow, error: MissingActiveVersionError) => Promise<void>;
  replayHeld?: (row: EventRow, agentId: string) => boolean;
}

export interface TaskSeed {
  row: EventRow;
  agentId: string;
  goal: string;
  requestedBy: string;
  hop: number;
  correlationId: string | null;
  wakeCap?: { limit: number; dropped: AgentMessageDroppedPayload };
  skipIfArchived?: boolean;
  admit?: (c: pg.PoolClient) => Promise<boolean>;
  workItem?: { id: string; rev: number };
  run: RunOrigin;
  input: Omit<ChannelTaskInput, 'taskId' | 'userId' | 'ownerAgentId' | 'sourceEventId'> & {
    alsoNamed?: string[];
  };
}

const INSERT_DELEGATED_TASK = `INSERT INTO runtime.task
  (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth, source_event_id, requested_by, hop, correlation_id, definition_version, parent_task_id, inherited_taint, run_id, unattended, origin_routine_id)
  VALUES ($1, $2, $3, 'queued', $4, $5, 'normal', $6, $7, $8, $9, $10, $11, $12, $13, $14, COALESCE((SELECT p.unattended FROM runtime.task p WHERE p.id = $12::public.ulid), false), (SELECT COALESCE(p.routine_id, p.origin_routine_id) FROM runtime.task p WHERE p.id = $12::public.ulid))
  ON CONFLICT (source_event_id, owner_agent_id) DO NOTHING RETURNING id`;

const INSERT_CREATED_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, $2, $3, $4, now(), $5, 'agent-runtime', 'system')`;

const SELECT_TASK_PARENT =
  'SELECT id, parent_task_id FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2';

export async function orSkip(call: Promise<{ id: string }>): Promise<string | undefined> {
  try {
    return (await call).id;
  } catch (error) {
    if (ConnectError.from(error).code === Code.NotFound) {
      return undefined;
    }
    throw error;
  }
}

export interface MissTracker {
  orSkip(call: Promise<{ id: string }>): Promise<string | undefined>;
  missed(): boolean;
}

export function trackMisses(): MissTracker {
  let missed = false;
  return {
    async orSkip(call) {
      const id = await orSkip(call);
      if (id === undefined) missed = true;
      return id;
    },
    missed: () => missed,
  };
}

async function recordTaskCreated(
  c: pg.PoolClient,
  deps: Pick<RoutingDeps, 'newId'>,
  seed: Pick<TaskSeed, 'row' | 'agentId' | 'workItem'> & {
    input: Pick<TaskSeed['input'], 'threadId' | 'side'>;
  },
  taskId: string,
): Promise<void> {
  await markWorkItem(c, taskId, seed);
  const { threadId, side } = seed.input;
  const body: TaskCreatedPayload = {
    ...{ taskId, ownerAgentId: seed.agentId, threadId },
    ...(side === true ? { side } : {}),
  };
  const event = [deps.newId(), taskId, EVENT_TYPES.taskCreated, JSON.stringify(body)];
  await c.query(INSERT_CREATED_EVENT, [...event, seed.row.user_id]);
}

interface Found {
  taskId: string;
  inserted: boolean;
  unattended: boolean;
}

type StoredTask = { id: string; unattended: boolean };
const found = (t: StoredTask, inserted: boolean): Found => ({
  taskId: t.id,
  inserted,
  unattended: t.unattended === true,
});

async function insertOrFind(
  deps: RoutingDeps,
  seed: TaskSeed,
  version: number,
): Promise<Found | Refusal> {
  const { row, agentId } = seed;
  const newTaskId = deps.newId();
  const params: (string | number | null | readonly string[])[] = [newTaskId, agentId, seed.goal];
  params.push(workflowIdFor(newTaskId), row.user_id, row.id, seed.requestedBy, seed.hop);
  params.push(seed.correlationId, version);
  return withUserContext(deps.pool, row.user_id, async (c) => {
    const refusal = await refused(c, deps, seed);
    if (refusal !== undefined) return refusal;
    const lineage = await lineageOf(c, seed.run, seed.input.taint ?? []);
    const res = await c.query<StoredTask>(insertTask(seed), withParent(seed, params, lineage));
    if (res.rows[0] !== undefined) {
      await recordTaskCreated(c, deps, seed, newTaskId);
      return found(res.rows[0], true);
    }
    const own = await c.query<StoredTask>(SELECT_TASK, [row.id, agentId]);
    return found(own.rows[0] ?? { id: newTaskId, unattended: false }, false);
  });
}

export interface DelegatedTaskSeed {
  row: EventRow;
  agentId: string;
  goal: string;
  requestedBy: string;
  hop: number;
  correlationId: string;
  parentTaskId: string;
  delegationDepth: number;
  definitionVersion: number | null;
  input: { threadId: string; taint?: readonly string[] };
}

export async function insertDelegatedTask(
  c: pg.PoolClient,
  deps: Pick<RoutingDeps, 'newId'>,
  seed: DelegatedTaskSeed,
): Promise<{ taskId: string; inserted: boolean } | undefined> {
  const { row, agentId, parentTaskId } = seed;
  const newTaskId = deps.newId();
  const params: (string | number | null | string[])[] = [newTaskId, agentId, seed.goal];
  params.push(workflowIdFor(newTaskId), row.user_id, seed.delegationDepth, row.id);
  params.push(seed.requestedBy, seed.hop, seed.correlationId, seed.definitionVersion);
  params.push(parentTaskId, ...(await lineageOf(c, { parentTaskId }, seed.input.taint ?? [])));
  const res = await c.query<{ id: string }>(INSERT_DELEGATED_TASK, params);
  if (res.rows[0] !== undefined) {
    await recordTaskCreated(c, deps, seed, newTaskId);
    return { taskId: res.rows[0].id, inserted: true };
  }
  const found = await c.query<{ id: string; parent_task_id: string | null }>(SELECT_TASK_PARENT, [
    row.id,
    agentId,
  ]);
  const existing = found.rows[0];
  if (existing === undefined || existing.parent_task_id !== seed.parentTaskId) return undefined;
  return { taskId: existing.id, inserted: false };
}

async function startWorkflow(deps: RoutingDeps, input: ChannelTaskInput): Promise<void> {
  try {
    await deps.temporal.workflow.start(TASK_WORKFLOW_NAME, {
      taskQueue: AGENT_RUNTIME_QUEUE,
      workflowId: workflowIdFor(input.taskId),
      args: [input],
      workflowIdReusePolicy: WorkflowIdReusePolicy.WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE,
    });
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) {
      throw error;
    }
  }
}

export async function createTaskFromSeed(deps: RoutingDeps, seed: TaskSeed): Promise<void> {
  if (deps.replayHeld?.(seed.row, seed.agentId) === false) return;
  const version = await versionOrSkipped(deps, seed.row, seed.agentId);
  if (version === null) return;
  if (version === undefined) return void deps.logger.warn({ event: 'task.no_agent' }, 'no agent');
  const found = await insertOrFind(deps, seed, version);
  if (typeof found === 'string') {
    const logged = found === 'paused' || found === 'archived';
    if (!logged && seed.wakeCap) logCapped(deps.logger, seed.wakeCap.dropped);
    return;
  }
  const { taskId, inserted, unattended } = found;
  const { row, agentId } = seed;
  await startWorkflow(deps, {
    ...seed.input,
    ...(unattended ? { unattended: true } : {}),
    taskId,
    userId: row.user_id,
    ownerAgentId: agentId,
    sourceEventId: row.id,
  });
  deps.logger.info({ event: 'task.routed', taskId, agentId, inserted }, 'task routed');
}

function messageInput(payload: MessageReceivedPayload): TaskSeed['input'] {
  return {
    threadId: payload.threadId,
    mode: 'normal',
    taintComplete: true,
    userText: userTextOfMessage(payload.text),
    ...attachmentsInput(payload.attachments),
    ...(payload.channel === undefined ? {} : { channel: payload.channel }),
    ...(payload.side === true ? { side: true } : {}),
  };
}

export async function createTask(
  deps: RoutingDeps,
  row: EventRow,
  payload: MessageReceivedPayload,
  agentId: string,
  correlationId: string | null = null,
  alsoNamed: string[] = [],
): Promise<void> {
  await createTaskFromSeed(deps, {
    row,
    agentId,
    goal: goalOfMessage(payload.text),
    requestedBy: 'user',
    hop: 0,
    correlationId,
    run: { root: row.id },
    input: { ...messageInput(payload), ...(alsoNamed.length === 0 ? {} : { alsoNamed }) },
  });
}
