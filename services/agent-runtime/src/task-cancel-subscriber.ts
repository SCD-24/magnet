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

/** Default cursor name of the task-cancel router. */
export const TASK_CANCEL_CURSOR_NAME = 'task-cancel-router';

const LOG_PREFIX = 'task_cancel';

/** Platform API appends the user's request with trust 'user' (0148). */
const SELECT_REQUESTS = selectEventsSql(EVENT_TYPES.taskCancelRequested, 'user');

/**
 * The named tasks of the event's user that are still unfinished and have a workflow; finished
 * tasks are left out, so cancelling them is a no-op. RLS scopes the read too.
 */
const SELECT_OPEN_TASKS = `SELECT t.id, t.workflow_id, t.owner_agent_id::text AS agent_id,
    ce.payload->>'threadId' AS thread_id
  FROM runtime.task t
  LEFT JOIN event_log.event ce ON ce.task_id = t.id AND ce.type = '${EVENT_TYPES.taskCreated}'
  WHERE t.id::text = ANY($1::text[]) AND t.user_id::text = $2 AND t.workflow_id IS NOT NULL
    AND t.status IN (${UNFINISHED_LIST})`;

/** An unfinished task with a workflow, as the cancel subscribers read it. */
export interface OpenTask {
  id: string;
  workflow_id: string;
  agent_id: string;
  thread_id: string | null;
}

/**
 * Close a task whose workflow is gone (never started or already closed) and record
 * task.cancelled, as its workflow would have; a task closed meanwhile, or whose step already
 * committed its reply, is left as it is.
 */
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

/**
 * Signal each task's workflow the reason, then cancel it; a workflow that is gone closes its task.
 * Shared with the account-erasure subscriber.
 */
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

/**
 * Stop the unfinished tasks a user asked to cancel: signal each workflow the reason, then cancel
 * it; the workflow records status 'cancelled' and task.cancelled. A workflow that is gone gets its
 * task closed here instead; any other cancel failure is logged and not retried, as for a deleted
 * agent. Tasks are read under the event's user, so another user's task ids match nothing.
 * @param deps - routing dependencies.
 * @param row - the task.cancel_requested event.
 * @returns true: the event is complete, so a replay of it is skipped (skipHandledReplays).
 */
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

/**
 * Create the task.cancel_requested subscriber: when the user stops tasks, cancel their workflows.
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
export function createTaskCancelSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriber(deps, {
    cursorName: TASK_CANCEL_CURSOR_NAME,
    selectSql: SELECT_REQUESTS,
    types: [EVENT_TYPES.taskCancelRequested],
    handle: (routing, row) => handleTaskCancelRequested(routing, row),
    skipHandledReplays: true,
  });
}
