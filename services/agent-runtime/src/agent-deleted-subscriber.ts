import { withUserContext } from '@magnet/db';
import { z } from 'zod';
import type { EventRow, RoutingDeps } from './routing.js';
import type { SpireEntries } from './spire-entries.js';
import { createEventSubscriber, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';
import { cancelWorkflow } from './workflow-cancel.js';
import { TASK_CANCEL_SIGNAL } from './workflows/task-cancel.js';
import type { TaskCancelSignal } from './workflows/task-cancel.js';

export const AGENT_DELETED_CURSOR_NAME = 'agent-deleted-router';

export const AGENT_DELETED_EVENT = 'agent.deleted';

const SELECT_DELETED = selectEventsSql(AGENT_DELETED_EVENT, 'system');

const SELECT_OPEN_WORKFLOWS = `SELECT id, workflow_id FROM runtime.task
  WHERE owner_agent_id::text = $1 AND workflow_id IS NOT NULL
    AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_control',
      'awaiting_delegations')`;
const MARK_CANCELLED = "UPDATE runtime.task SET status = 'cancelled' WHERE id = $1";

const PURGE_PLANS = 'SELECT runtime.purge_agent_plans($1)';

const PURGE_WORK_ITEMS = 'SELECT runtime.purge_agent_work_items($1)';

const DELETED_SIGNAL = {
  name: TASK_CANCEL_SIGNAL,
  arg: { reason: 'agent_deleted' } satisfies TaskCancelSignal,
};

const payloadSchema = z.object({ agent_id: z.string().min(1) });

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
