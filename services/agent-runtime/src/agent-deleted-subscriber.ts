import { withUserContext } from '@magnet/db';
import { z } from 'zod';
import type { EventRow, RoutingDeps } from './routing.js';
import type { SpireEntries } from './spire-entries.js';
import { createEventSubscriber, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';
import { cancelWorkflow } from './workflow-cancel.js';
import { TASK_CANCEL_SIGNAL } from './workflows/task-cancel.js';
import type { TaskCancelSignal } from './workflows/task-cancel.js';

/** Default cursor name of the agent-deleted router. */
export const AGENT_DELETED_CURSOR_NAME = 'agent-deleted-router';

/** Event type agent-registry appends when an archived agent is permanently deleted (#297). */
export const AGENT_DELETED_EVENT = 'agent.deleted';

const SELECT_DELETED = selectEventsSql(AGENT_DELETED_EVENT, 'system');

/** Tasks of the deleted agent that may still have a live workflow. */
const SELECT_OPEN_WORKFLOWS = `SELECT id, workflow_id FROM runtime.task
  WHERE owner_agent_id::text = $1 AND workflow_id IS NOT NULL
    AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_control',
      'awaiting_delegations')`;
const MARK_CANCELLED = "UPDATE runtime.task SET status = 'cancelled' WHERE id = $1";

/** Removes the agent's plans and repo maps; returns the number of plans removed. */
const PURGE_PLANS = 'SELECT runtime.purge_agent_plans($1)';

/** Removes the agent's work items and access rows; returns the number of items removed. */
const PURGE_WORK_ITEMS = 'SELECT runtime.purge_agent_work_items($1)';

/**
 * Sent to each workflow before it is cancelled, so it records its task as cancelled for the right
 * reason. Without it a child task would be recorded as cancelled by its parent (#1476).
 */
const DELETED_SIGNAL = {
  name: TASK_CANCEL_SIGNAL,
  arg: { reason: 'agent_deleted' } satisfies TaskCancelSignal,
};

const payloadSchema = z.object({ agent_id: z.string().min(1) });

/**
 * Cancel the Temporal workflows of a permanently deleted agent's open tasks (each told the
 * `agent_deleted` reason first, so it records its own cancel with that reason) and mark the tasks
 * cancelled, so nothing keeps running for an agent that no longer exists. Then remove the agent's
 * plans, repo maps and work items and its SPIRE entry. A failure in any step is not caught, so the subscriber
 * retries the event.
 * @param deps - routing dependencies.
 * @param row - the agent.deleted event.
 */
export async function handleAgentDeleted(
  deps: RoutingDeps & { spire?: SpireEntries },
  row: EventRow,
): Promise<void> {
  const parsed = payloadSchema.safeParse(row.payload);
  if (!parsed.success) {
    deps.logger.warn({ event: 'agent_deleted.invalid', eventId: row.id }, 'skipping invalid event');
    return;
  }
  const open = await withUserContext(deps.pool, row.user_id, (c) =>
    c.query<{ id: string; workflow_id: string }>(SELECT_OPEN_WORKFLOWS, [parsed.data.agent_id]),
  );
  for (const { id, workflow_id: workflowId } of open.rows) {
    await cancelWorkflow(deps, workflowId, 'agent_deleted', DELETED_SIGNAL);
    await withUserContext(deps.pool, row.user_id, (c) => c.query(MARK_CANCELLED, [id]));
  }
  await withUserContext(deps.pool, row.user_id, (c) =>
    c.query(PURGE_PLANS, [parsed.data.agent_id]),
  );
  await withUserContext(deps.pool, row.user_id, (c) =>
    c.query(PURGE_WORK_ITEMS, [parsed.data.agent_id]),
  );
  await deps.spire?.removeAgentEntry(parsed.data.agent_id);
}

/**
 * Create the agent.deleted subscriber: when an archived agent is permanently deleted, cancel
 * its open task workflows and remove its SPIRE entry.
 * @param deps - pool, LISTEN client factory, clients, logger and the optional SPIRE entries.
 * @returns start/stop/drain controls.
 */
export function createAgentDeletedSubscriber(
  deps: SubscriberDeps & { spire?: SpireEntries },
): Subscriber {
  return createEventSubscriber(deps, {
    cursorName: AGENT_DELETED_CURSOR_NAME,
    selectSql: SELECT_DELETED,
    types: [AGENT_DELETED_EVENT],
    handle: (routing, row) => handleAgentDeleted({ ...routing, spire: deps.spire }, row),
  });
}
