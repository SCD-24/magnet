import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, taskCancelRequestedPayloadSchema } from '@magnet/runtime-contracts';
import type { TaskCancelledPayload, TaskCancelReason } from '@magnet/runtime-contracts';
import type { EventRow, RoutingDeps } from './routing.js';
import { createEventSubscriber, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';
import { closeCancelledTask } from './task-cancel-record.js';
import { UNFINISHED_LIST } from './thread-turn.js';
import { cancelWorkflow } from './workflow-cancel.js';
import { TASK_CANCEL_SIGNAL } from './workflows/task-cancel.js';
import type { TaskCancelSignal } from './workflows/task-cancel.js';

export const TASK_CANCEL_CURSOR_NAME = 'task-cancel-router';

const LOG_PREFIX = 'task_cancel';

const SELECT_REQUESTS = selectEventsSql(EVENT_TYPES.taskCancelRequested, 'user');

const SELECT_OPEN_TASKS = `SELECT t.id, t.workflow_id, t.owner_agent_id::text AS agent_id,
    ce.payload->>'threadId' AS thread_id
  FROM runtime.task t
  LEFT JOIN event_log.event ce ON ce.task_id = t.id AND ce.type = '${EVENT_TYPES.taskCreated}'
  WHERE t.id::text = ANY($1::text[]) AND t.user_id::text = $2 AND t.workflow_id IS NOT NULL
    AND t.status IN (${UNFINISHED_LIST})`;

export interface OpenTask {
  id: string;
  workflow_id: string;
  agent_id: string;
  thread_id: string | null;
}

async function closeOrphan(
  deps: RoutingDeps,
  userId: string,
  task: OpenTask,
  reason: TaskCancelReason,
): Promise<void> {
  const payload: TaskCancelledPayload = {
    taskId: task.id,
    agentId: task.agent_id,
    ...(task.thread_id === null ? {} : { threadId: task.thread_id }),
    reason,
  };
  const closed = await closeCancelledTask(deps.pool, deps.newId, {
    userId,
    taskId: task.id,
    payload,
  });
  if (closed.kind === 'cancelled')
    deps.logger.info({ event: 'task_cancel.orphan_closed', taskId: task.id }, 'closed');
}

export async function cancelAll(
  deps: RoutingDeps,
  userId: string,
  tasks: OpenTask[],
  reason: TaskCancelReason,
): Promise<void> {
  const signal = { name: TASK_CANCEL_SIGNAL, arg: { reason } satisfies TaskCancelSignal };
  for (const task of tasks) {
    const outcome = await cancelWorkflow(deps, task.workflow_id, LOG_PREFIX, signal);
    if (outcome === 'gone') await closeOrphan(deps, userId, task, reason);
  }
}

export async function handleTaskCancelRequested(
  deps: RoutingDeps,
  row: EventRow,
): Promise<boolean> {
  const parsed = taskCancelRequestedPayloadSchema.safeParse(row.payload);
  if (!parsed.success) {
    deps.logger.warn({ event: 'task_cancel.invalid', eventId: row.id }, 'skipping invalid event');
    return true;
  }
  const { taskIds, reason } = parsed.data;
  const open = await withUserContext(deps.pool, row.user_id, (c) =>
    c.query<OpenTask>(SELECT_OPEN_TASKS, [taskIds, row.user_id]),
  );
  deps.logger.info(
    {
      event: 'task_cancel.requested',
      eventId: row.id,
      named: taskIds.length,
      open: open.rows.length,
    },
    'cancelling tasks',
  );
  await cancelAll(deps, row.user_id, open.rows, reason);
  return true;
}

export function createTaskCancelSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriber(deps, {
    cursorName: TASK_CANCEL_CURSOR_NAME,
    selectSql: SELECT_REQUESTS,
    types: [EVENT_TYPES.taskCancelRequested],
    handle: (routing, row) => handleTaskCancelRequested(routing, row),
    skipHandledReplays: true,
  });
}
