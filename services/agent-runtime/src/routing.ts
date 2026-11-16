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
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { logCapped, recordDropped } from './agent-message-dropped.js';
import type { GuardClient } from './agent-message-guard.js';
import { attachmentsInput, goalOfMessage, userTextOfMessage } from './attachment-chain.js';
import type { WakeRetryLimits } from './config.js';
import type { ChannelTaskInput } from './delivery-types.js';
import type { AlertRecorder } from './guard-error.js';
import { lineageOf } from './run-id.js';
import type { RunOrigin } from './run-id.js';

/** A message.received row as read by the subscriber. */
export interface EventRow {
  id: string;
  user_id: string;
  payload: unknown;
}

/** Registry client surface used for routing. */
export interface AgentsClient {
  /**
   * `definitionVersion` is the agent's active definition version (the registry's Agent view);
   * `handle` is its handle without @, when the registry returns one; `canDelegateTo` lists the
   * agent ids its active definition may delegate to (absent or empty: none).
   */
  getAgent(req: { userId: string; agentId: string }): Promise<{
    id: string;
    definitionVersion?: string;
    handle?: string;
    canDelegateTo?: string[];
  }>;
  resolveHandle(req: { userId: string; handle: string }): Promise<{ id: string }>;
  getDefaultAgent(req: { userId: string }): Promise<{ id: string }>;
}

/** The registry lookup that pins a task to its owner's active definition version. */
export interface VersionLookup {
  getAgent(req: { userId: string; agentId: string }): Promise<{ definitionVersion?: string }>;
}

/** Temporal client surface used to start workflows. */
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
    /** Handle of a running workflow; present on the real Temporal client. */
    getHandle?(workflowId: string): {
      signal(name: string, arg: unknown): Promise<void>;
      cancel?(): Promise<unknown>;
    };
  };
}

/** Dependencies of task routing. */
export interface RoutingDeps {
  pool: pg.Pool;
  agents: AgentsClient;
  temporal: WorkflowStarter;
  logger: Logger;
  newId: () => string;
  /** Agent message caps for the agent.message subscriber; the contract defaults apply when unset. */
  agentMessageLimits?: AgentMessageLimits;
  /** Max room members woken by one room message; the config default applies when unset. */
  roomMaxWakes?: number;
  /** Policy Guard for agent-to-agent wakes (room @mentions); see agent-wake.ts. */
  guard?: GuardClient;
  /** Per-event retry cap of the wake subscribers; the config defaults apply when unset. */
  wakeRetry?: WakeRetryLimits;
  /** Receives agent_wake.* alerts; structured error logs when unset. */
  alerts?: AlertRecorder;
  /** Clock, ms since epoch, for the retry age cap (test seam); Date.now when unset. */
  now?: () => number;
}

/** What a routed task is created from; the source event and recipient make it idempotent. */
export interface TaskSeed {
  /** The source event row; (row.id, agentId) is the idempotency key of the task. */
  row: EventRow;
  /** Owner (recipient) agent. */
  agentId: string;
  /** Stored in runtime.task.goal (readable by platform readers: never put untrusted text here). */
  goal: string;
  /** Stored in runtime.task.requested_by, e.g. 'user' or 'agent:<id>'. */
  requestedBy: string;
  /** Stored in runtime.task.hop. */
  hop: number;
  /** Stored in runtime.task.correlation_id; null for tasks outside an agent conversation. */
  correlationId: string | null;
  /**
   * Per-conversation wake cap: when the correlation already has `limit` tasks, sub-agent child
   * tasks aside (and none is this seed's own, idempotent one), no task is created and `dropped` is recorded instead.
   */
  wakeCap?: { limit: number; dropped: AgentMessageDroppedPayload };
  /** Stored in runtime.task.run_id: a new run at its root, else the run of the waking task. */
  run: RunOrigin;
  /** Workflow input minus the ids derived from the row and the new task. */
  input: Omit<ChannelTaskInput, 'taskId' | 'userId' | 'ownerAgentId' | 'sourceEventId'> & {
    /** Handles of the room members the message named but did not wake; absent unless several were named. */
    alsoNamed?: string[];
  };
}

const insertTask = (seed: Pick<TaskSeed, 'input'>): string => `INSERT INTO runtime.task
  (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth, source_event_id, requested_by, hop, correlation_id, definition_version, inherited_taint, run_id, unattended)
  VALUES ($1, $2, $3, 'queued', $4, $5, 'normal', 0, $6, $7, $8, $9, $10, $11, $12, ${seed.input.unattended === true})
  ON CONFLICT (source_event_id, owner_agent_id) DO NOTHING RETURNING id`;

const INSERT_DELEGATED_TASK = `INSERT INTO runtime.task
  (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth, source_event_id, requested_by, hop, correlation_id, definition_version, parent_task_id, inherited_taint, run_id, unattended)
  VALUES ($1, $2, $3, 'queued', $4, $5, 'normal', $6, $7, $8, $9, $10, $11, $12, $13, $14, COALESCE((SELECT p.unattended FROM runtime.task p WHERE p.id = $12::public.ulid), false))
  ON CONFLICT (source_event_id, owner_agent_id) DO NOTHING RETURNING id`;

const INSERT_CREATED_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, $2, $3, $4, now(), $5, 'agent-runtime', 'system')`;

const SELECT_TASK =
  'SELECT id FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2';

const SELECT_TASK_PARENT =
  'SELECT id, parent_task_id FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2';

// Serializes wake-cap checks per conversation so concurrent deliveries cannot overshoot.
const LOCK_CORRELATION = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

// A sub-agent's child task carries its parent's correlation id (the Guard reads the room chain from
// it) but is internal work of one agent's task, not a wake of another agent: it is not counted.
const COUNT_CORRELATION_TASKS = `SELECT count(*)::int AS n FROM runtime.task t
  WHERE t.correlation_id = $1
    AND NOT EXISTS (SELECT 1 FROM runtime.sub_agent s WHERE s.child_task_id = t.id)`;

/**
 * Await a registry lookup, mapping NotFound to undefined.
 * @param call - the lookup.
 * @returns the agent id, or undefined when the agent does not exist.
 */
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

/** An orSkip that remembers whether any of its lookups answered NotFound. */
export interface MissTracker {
  orSkip(call: Promise<{ id: string }>): Promise<string | undefined>;
  /** Whether any lookup so far answered NotFound. */
  missed(): boolean;
}

/** Create a {@link MissTracker}: one per routed event. */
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

/** Whether the seed's conversation is at its wake cap and this seed has no task yet. */
async function wakeCapped(c: pg.PoolClient, seed: TaskSeed): Promise<boolean> {
  const { wakeCap, correlationId, row, agentId } = seed;
  if (wakeCap === undefined || correlationId === null) return false;
  await c.query(LOCK_CORRELATION, [correlationId]);
  const own = await c.query(SELECT_TASK, [row.id, agentId]);
  if (own.rows.length > 0) return false;
  const count = await c.query<{ n: number }>(COUNT_CORRELATION_TASKS, [correlationId]);
  return (count.rows[0]?.n ?? 0) >= wakeCap.limit;
}

/**
 * The owner agent's active definition version, to pin on the task: the Guard blocks every
 * proposal of a task whose version is unset (definition_version_unset), and compares the
 * version the worker sends against it. Null when the registry reports none (or no agent).
 * @param deps - the registry lookup.
 * @param userId - tenant id.
 * @param agentId - the task's owner agent.
 */
export async function activeVersionOf(
  deps: { agents: VersionLookup },
  userId: string,
  agentId: string,
): Promise<number | null> {
  try {
    const agent = await deps.agents.getAgent({ userId, agentId });
    const version = Number.parseInt(agent.definitionVersion ?? '', 10);
    return Number.isSafeInteger(version) ? version : null;
  } catch (error) {
    if (ConnectError.from(error).code === Code.NotFound) return null;
    throw error;
  }
}

/** Record the task.created event for a freshly inserted task, on the caller's transaction. */
async function recordTaskCreated(
  c: pg.PoolClient,
  deps: Pick<RoutingDeps, 'newId'>,
  seed: Pick<TaskSeed, 'row' | 'agentId'> & { input: { threadId: string } },
  taskId: string,
): Promise<void> {
  const body = { taskId, ownerAgentId: seed.agentId, threadId: seed.input.threadId };
  const event = [deps.newId(), taskId, EVENT_TYPES.taskCreated, JSON.stringify(body)];
  await c.query(INSERT_CREATED_EVENT, [...event, seed.row.user_id]);
}

/** Insert the task and its task.created event in one transaction so they commit together. */
async function insertOrFind(
  deps: RoutingDeps,
  seed: TaskSeed,
): Promise<{ taskId: string; inserted: boolean } | undefined> {
  const { row, agentId } = seed;
  const newTaskId = deps.newId();
  const params: (string | number | null | readonly string[])[] = [newTaskId, agentId, seed.goal];
  const version = await activeVersionOf(deps, row.user_id, agentId);
  params.push(workflowIdFor(newTaskId), row.user_id, row.id, seed.requestedBy, seed.hop);
  params.push(seed.correlationId, version);
  return withUserContext(deps.pool, row.user_id, async (c) => {
    if (await wakeCapped(c, seed)) {
      if (seed.wakeCap !== undefined) await recordDropped(c, deps.newId, seed.wakeCap.dropped);
      return undefined;
    }
    const lineage = await lineageOf(c, seed.run, seed.input.taint ?? []);
    const res = await c.query<{ id: string }>(insertTask(seed), [...params, ...lineage]);
    if (res.rows[0] !== undefined) {
      await recordTaskCreated(c, deps, seed, newTaskId);
      return { taskId: res.rows[0].id, inserted: true };
    }
    const found = await c.query<{ id: string }>(SELECT_TASK, [row.id, agentId]);
    return { taskId: found.rows[0]?.id ?? newTaskId, inserted: false };
  });
}

/** What a delegated child task is created from; the delegation event makes it idempotent. */
export interface DelegatedTaskSeed {
  /** The delegation's agent.message event; (row.id, agentId) is the idempotency key. */
  row: EventRow;
  /** The delegate (owner of the child task). */
  agentId: string;
  /** Stored in runtime.task.goal (never untrusted text). */
  goal: string;
  requestedBy: string;
  hop: number;
  correlationId: string;
  parentTaskId: string;
  delegationDepth: number;
  /** The delegate's active definition version (see {@link activeVersionOf}); null when unset. */
  definitionVersion: number | null;
  /** The child task's thread (for the task.created event) and the delegating turn's taint. */
  input: { threadId: string; taint?: readonly string[] };
}

/**
 * Insert (idempotently) a delegated child task and its task.created event on the caller's
 * transaction, so they commit together with whatever the caller wrote there (the delegation
 * row and its event); never starts its workflow. A task already holding the key is adopted
 * only when it is this parent's child: one created for the same event by anything else (an
 * ordinary wake) is never taken over.
 * @param c - a client inside the caller's user-scoped transaction.
 * @param deps - id generator.
 * @param seed - what the child task is created from.
 * @returns the child task id (the first one on a repeat) and whether it was inserted now;
 *   undefined when the task holding the key is not this parent's child.
 */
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

/**
 * Create (idempotently) the task for one seed and start its workflow.
 * Reprocessing an event never creates a second task; the workflow start is attempted
 * again but rejected as a duplicate when it already ran, so a crash between the insert
 * and the start heals on the next drain.
 * @param deps - routing dependencies.
 * @param seed - what the task is created from.
 */
export async function createTaskFromSeed(deps: RoutingDeps, seed: TaskSeed): Promise<void> {
  const found = await insertOrFind(deps, seed);
  if (found === undefined) {
    const { wakeCap } = seed;
    if (wakeCap !== undefined) logCapped(deps.logger, wakeCap.dropped);
    return;
  }
  const { taskId, inserted } = found;
  const { row, agentId } = seed;
  await startWorkflow(deps, {
    ...seed.input,
    taskId,
    userId: row.user_id,
    ownerAgentId: agentId,
    sourceEventId: row.id,
  });
  deps.logger.info({ event: 'task.routed', taskId, agentId, inserted }, 'task routed');
}

/** The workflow input a user message gives its task. */
function messageInput(payload: MessageReceivedPayload): TaskSeed['input'] {
  return {
    threadId: payload.threadId,
    mode: 'normal',
    userText: userTextOfMessage(payload.text),
    ...attachmentsInput(payload.attachments),
    ...(payload.channel === undefined ? {} : { channel: payload.channel }),
  };
}

/**
 * Create (idempotently) the task for one target agent of a message.received event.
 * @param deps - routing dependencies.
 * @param row - the source event row.
 * @param payload - parsed message.received payload.
 * @param agentId - owner agent.
 * @param correlationId - shared by the tasks of one room message; null outside rooms.
 * @param alsoNamed - handles of the room members the message named but did not wake; set on the
 *   task input as `alsoNamed` only when non-empty.
 */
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
