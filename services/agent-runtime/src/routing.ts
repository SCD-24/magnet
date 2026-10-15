import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import { WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy } from '@temporalio/client';
<<<<<<< HEAD
import { AGENT_RUNTIME_QUEUE, EVENT_TYPES, workflowIdFor } from '@magnet/runtime-contracts';
import type { MessageReceivedPayload } from '@magnet/runtime-contracts';
=======
import {
  AGENT_RUNTIME_QUEUE,
  EVENT_TYPES,
  TASK_WORKFLOW_NAME,
  workflowIdFor,
} from '@magnet/runtime-contracts';
import type { MessageReceivedPayload, TaskWorkflowInput } from '@magnet/runtime-contracts';
>>>>>>> origin/main
import type pg from 'pg';
import type { ChannelTaskInput } from './delivery-types.js';

/** A message.received row as read by the subscriber. */
export interface EventRow {
  id: string;
  user_id: string;
  payload: unknown;
}

/** Registry client surface used for routing. */
export interface AgentsClient {
  getAgent(req: { userId: string; agentId: string }): Promise<{ id: string }>;
  resolveHandle(req: { userId: string; handle: string }): Promise<{ id: string }>;
  getDefaultAgent(req: { userId: string }): Promise<{ id: string }>;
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
  };
}

/** Dependencies of task routing. */
export interface RoutingDeps {
  pool: pg.Pool;
  agents: AgentsClient;
  temporal: WorkflowStarter;
  logger: Logger;
  newId: () => string;
}

const INSERT_TASK = `INSERT INTO runtime.task
  (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth, source_event_id, requested_by)
  VALUES ($1, $2, $3, 'queued', $4, $5, 'normal', 0, $6, 'user')
  ON CONFLICT (source_event_id, owner_agent_id) DO NOTHING RETURNING id`;

const INSERT_CREATED_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, $2, $3, $4, now(), $5, 'agent-runtime', 'system')`;

const SELECT_TASK =
  'SELECT id FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2';

async function orSkip(call: Promise<{ id: string }>): Promise<string | undefined> {
  try {
    return (await call).id;
  } catch (error) {
    if (ConnectError.from(error).code === Code.NotFound) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Resolve the agents an event addresses: targetAgentId, else mentions, else the default agent.
 * @param deps - routing dependencies.
 * @param userId - tenant id.
 * @param payload - parsed message.received payload.
 * @returns distinct agent ids (unknown agents are skipped).
 */
export async function resolveTargets(
  deps: RoutingDeps,
  userId: string,
  payload: MessageReceivedPayload,
): Promise<string[]> {
  let ids: (string | undefined)[];
  if (payload.targetAgentId !== undefined) {
    ids = [await orSkip(deps.agents.getAgent({ userId, agentId: payload.targetAgentId }))];
  } else if (payload.mentions.length > 0) {
    ids = await Promise.all(
      payload.mentions.map((handle) => orSkip(deps.agents.resolveHandle({ userId, handle }))),
    );
  } else {
    ids = [await orSkip(deps.agents.getDefaultAgent({ userId }))];
  }
  return [...new Set(ids.filter((id): id is string => id !== undefined))];
}

/** Insert the task and its task.created event in one transaction so they commit together. */
async function insertOrFind(
  deps: RoutingDeps,
  row: EventRow,
  payload: MessageReceivedPayload,
  agentId: string,
): Promise<{ taskId: string; inserted: boolean }> {
  const newTaskId = deps.newId();
  return withUserContext(deps.pool, row.user_id, async (c) => {
    const params = [newTaskId, agentId, payload.text, workflowIdFor(newTaskId)];
    params.push(row.user_id, row.id);
    const res = await c.query<{ id: string }>(INSERT_TASK, params);
    if (res.rows[0] !== undefined) {
      const body = { taskId: newTaskId, ownerAgentId: agentId, threadId: payload.threadId };
      const event = [deps.newId(), newTaskId, EVENT_TYPES.taskCreated, JSON.stringify(body)];
      await c.query(INSERT_CREATED_EVENT, [...event, row.user_id]);
      return { taskId: res.rows[0].id, inserted: true };
    }
    const found = await c.query<{ id: string }>(SELECT_TASK, [row.id, agentId]);
    return { taskId: found.rows[0]?.id ?? newTaskId, inserted: false };
  });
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
 * Create (idempotently) the task for one target agent and start its workflow.
 * Reprocessing an event never creates a second task; the workflow start is attempted
 * again but rejected as a duplicate when it already ran.
 * @param deps - routing dependencies.
 * @param row - the source event row.
 * @param payload - parsed message.received payload.
 * @param agentId - owner agent.
 */
export async function createTask(
  deps: RoutingDeps,
  row: EventRow,
  payload: MessageReceivedPayload,
  agentId: string,
): Promise<void> {
  const { taskId, inserted } = await insertOrFind(deps, row, payload, agentId);
  await startWorkflow(deps, {
    taskId,
    userId: row.user_id,
    ownerAgentId: agentId,
    threadId: payload.threadId,
    sourceEventId: row.id,
    mode: 'normal',
    userText: payload.text,
    ...(payload.channel === undefined ? {} : { channel: payload.channel }),
  });
  deps.logger.info({ event: 'task.routed', taskId, agentId, inserted }, 'task routed');
}
