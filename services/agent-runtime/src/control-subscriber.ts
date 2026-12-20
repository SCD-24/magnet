import { withUserContext } from '@magnet/db';
import {
  COMPUTER_CONTROL_CHANGED_EVENT,
  CONTROL_RELEASED_SIGNAL,
  controlChangedSchema,
} from '@magnet/runtime-contracts';
import type { ControlReleasedSignal } from '@magnet/runtime-contracts';
import type { EventRow, RoutingDeps } from './routing.js';
import { createEventSubscriber, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';

export const CONTROL_CURSOR_NAME = 'control-release-router';

const SELECT_CONTROL_CHANGES = selectEventsSql(COMPUTER_CONTROL_CHANGED_EVENT, 'system');

const SELECT_ACTIVE_WORKFLOWS = `SELECT workflow_id FROM runtime.task
  WHERE owner_agent_id::text = $1 AND status IN ('running', 'awaiting_control')`;

function releasedToAgent(change: { from: string; to: string }): boolean {
  return change.to === 'agent' && (change.from === 'user' || change.from === 'handoff_pending');
}

async function signalOne(deps: RoutingDeps, workflowId: string, agentId: string): Promise<void> {
  const handle = deps.temporal.workflow.getHandle?.(workflowId);
  if (handle === undefined) {
    deps.logger.warn({ event: 'control.no_signaler', workflowId }, 'cannot signal');
    return;
  }
  const signal: ControlReleasedSignal = { agentId };
  try {
    await handle.signal(CONTROL_RELEASED_SIGNAL, signal);
  } catch (error) {
    deps.logger.warn({ event: 'control.signal_failed', workflowId, err: String(error) }, 'signal');
  }
}

export async function handleControlChange(deps: RoutingDeps, row: EventRow): Promise<void> {
  const parsed = controlChangedSchema.safeParse(row.payload);
  if (!parsed.success) {
    deps.logger.warn({ event: 'control.invalid', eventId: row.id }, 'skipping invalid event');
    return;
  }
  if (!releasedToAgent(parsed.data)) return;
  const agentId = parsed.data.agent_id;
  const found = await withUserContext(deps.pool, row.user_id, (c) =>
    c.query<{ workflow_id: string }>(SELECT_ACTIVE_WORKFLOWS, [agentId]),
  );
  for (const { workflow_id: workflowId } of found.rows) {
    await signalOne(deps, workflowId, agentId);
  }
}

export function createControlSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriber(deps, {
    cursorName: CONTROL_CURSOR_NAME,
    selectSql: SELECT_CONTROL_CHANGES,
    types: [COMPUTER_CONTROL_CHANGED_EVENT],
    handle: handleControlChange,
  });
}
