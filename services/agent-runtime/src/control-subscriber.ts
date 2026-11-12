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

/** Default cursor name of the control-release router. */
export const CONTROL_CURSOR_NAME = 'control-release-router';

const SELECT_CONTROL_CHANGES = selectEventsSql(COMPUTER_CONTROL_CHANGED_EVENT, 'system');

// 'running' is included: the task may not have recorded awaiting_control yet when the user hands back.
const SELECT_ACTIVE_WORKFLOWS = `SELECT workflow_id FROM runtime.task
  WHERE owner_agent_id::text = $1 AND status IN ('running', 'awaiting_control')`;

/** Whether the change gave the computer back to the agent from a user-held state. */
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
    // A workflow that already ended has nothing to wake; anything else is logged, not retried.
    deps.logger.warn({ event: 'control.signal_failed', workflowId, err: String(error) }, 'signal');
  }
}

/**
 * Wake the agent's running task workflows when a control change gives the computer back to it.
 * @param deps - routing dependencies.
 * @param row - the computer.control_changed event.
 */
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

/**
 * Create the computer.control_changed subscriber: when the user hands the computer back (or a
 * timeout returns it), signal the agent's running task workflows so a refused computer action
 * can be retried.
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
export function createControlSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriber(deps, {
    cursorName: CONTROL_CURSOR_NAME,
    selectSql: SELECT_CONTROL_CHANGES,
    types: [COMPUTER_CONTROL_CHANGED_EVENT],
    handle: handleControlChange,
  });
}
