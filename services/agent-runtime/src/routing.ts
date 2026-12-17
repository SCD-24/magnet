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
    /** The tools of the active definition; absent when the lookup does not report them. */
    tools?: { toolId: string }[];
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
  /** Caps of the work-item wake budget a room pause resume replays under; the contract defaults when unset. */
  workItemWakeLimits?: WorkItemWakeLimits;
  /**
   * Room pause replay only (room-pause-replay.ts): a wake whose agent has no active version is
   * handed here and skipped (no task) instead of throwing. Unset: it throws.
   */
  onMissingVersion?: (row: EventRow, error: MissingActiveVersionError) => Promise<void>;
  /** Room pause replay only: false for an agent the pause did not hold (no Guard ask, no task). */
  replayHeld?: (row: EventRow, agentId: string) => boolean;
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
  skipIfArchived?: boolean; // no task when the thread or room is archived at the insert (#1214 R2)
  /** Gate run on the insert's own transaction before the task row: false creates no task. */
  admit?: (c: pg.PoolClient) => Promise<boolean>;
  /** The work item a wake is for and its revision then: stored in work_item_id and work_item_rev. */
  workItem?: { id: string; rev: number };
  /** Stored in runtime.task.run_id: a new run at its root, else the run of the waking task. */
  run: RunOrigin;
  /** Workflow input minus the ids derived from the row and the new task. */
  input: Omit<ChannelTaskInput, 'taskId' | 'userId' | 'ownerAgentId' | 'sourceEventId'> & {
    /** Handles of the room members the message named but did not wake; absent unless several were named. */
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

/** Record the task.created event for a freshly inserted task (and bind a work-item wake to its item), on the caller's transaction. */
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

/** What the insert or the lookup of a task found. */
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

/**
 * Insert the task and its task.created event in one transaction so they commit together.
 * @returns what was found, or why no task was created.
 */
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
  /** The delegate's active definition version (see pinnableVersionOf); null when unset. */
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
  if (deps.replayHeld?.(seed.row, seed.agentId) === false) return;
  const version = await versionOrSkipped(deps, seed.row, seed.agentId);
  if (version === null) return; // skipped by deps.onMissingVersion
  if (version === undefined) return void deps.logger.warn({ event: 'task.no_agent' }, 'no agent');
  const found = await insertOrFind(deps, seed, version);
  if (typeof found === 'string') {
    // A held wake or an archived thread was logged where found (room-pause-state.ts, routing-task-sql.ts).
    const logged = found === 'paused' || found === 'archived';
    if (!logged && seed.wakeCap) logCapped(deps.logger, seed.wakeCap.dropped);
    return;
  }
  const { taskId, inserted, unattended } = found;
  const { row, agentId } = seed;
  // The stored state, which may have been inherited from the sender task, not just the seed's.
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

/** The workflow input a user message gives its task. */
function messageInput(payload: MessageReceivedPayload): TaskSeed['input'] {
  return {
    threadId: payload.threadId,
    mode: 'normal',
    taintComplete: true, // a human message inherits no labels: its empty taint is complete
    userText: userTextOfMessage(payload.text),
    ...attachmentsInput(payload.attachments),
    ...(payload.channel === undefined ? {} : { channel: payload.channel }),
    ...(payload.side === true ? { side: true } : {}),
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
