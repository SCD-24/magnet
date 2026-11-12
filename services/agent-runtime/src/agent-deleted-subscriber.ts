import { withUserContext } from '@magnet/db';
import { z } from 'zod';
import type { EventRow, RoutingDeps } from './routing.js';
import type { SpireEntries } from './spire-entries.js';
import { createEventSubscriber, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';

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

const payloadSchema = z.object({ agent_id: z.string().min(1) });

async function cancelOne(deps: RoutingDeps, workflowId: string): Promise<void> {
  const handle = deps.temporal.workflow.getHandle?.(workflowId);
  if (handle?.cancel === undefined) {
    deps.logger.warn({ event: 'agent_deleted.no_canceller', workflowId }, 'cannot cancel');
    return;
  }
  try {
    await handle.cancel();
  } catch (error) {
    // A workflow that already ended has nothing to cancel; anything else is logged, not retried.
    deps.logger.warn(
      { event: 'agent_deleted.cancel_failed', workflowId, err: String(error) },
      'cancel',
    );
  }
}

/**
 * Cancel the Temporal workflows of a permanently deleted agent's open tasks and mark the tasks
 * cancelled, so nothing keeps running for an agent that no longer exists.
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
    await cancelOne(deps, workflowId);
    await withUserContext(deps.pool, row.user_id, (c) => c.query(MARK_CANCELLED, [id]));
  }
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
