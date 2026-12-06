import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type { EventRow, RoutingDeps } from './routing.js';
import { createEventSubscriberFromNow, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';
import { sleepAgentVms } from './account-erasure-vms.js';
import type { ErasureComputerClient, SleepResult } from './account-erasure-vms.js';
import { cancelAll } from './task-cancel-subscriber.js';
import type { OpenTask } from './task-cancel-subscriber.js';
import { UNFINISHED_LIST } from './thread-turn.js';

/** Default cursor name of the account-erasure router. */
export const ACCOUNT_ERASURE_CURSOR_NAME = 'account-erasure-router';

/** Platform API appends the request with trust 'user' and source 'platform-api' (0310). */
const SELECT_REQUESTS = selectEventsSql(
  EVENT_TYPES.accountErasureRequested,
  'user',
  'platform-api',
);

/** Tasks fetched per round; the next round continues after the last id, so a task whose cancel failed is not re-read. */
const PAGE_SIZE = 200;

/**
 * The next page of the user's unfinished tasks that have a workflow, after id $2, any agent.
 * RLS scopes the read to the event's user too.
 */
const SELECT_OPEN_TASKS = `SELECT t.id, t.workflow_id, t.owner_agent_id::text AS agent_id,
    ce.payload->>'threadId' AS thread_id
  FROM runtime.task t
  LEFT JOIN event_log.event ce ON ce.task_id = t.id AND ce.type = '${EVENT_TYPES.taskCreated}'
  WHERE t.user_id::text = $1 AND t.id > $2 AND t.workflow_id IS NOT NULL
    AND t.status IN (${UNFINISHED_LIST})
  ORDER BY t.id LIMIT ${String(PAGE_SIZE)}`;

/** One log line with counts only. */
function logStopped(
  deps: Pick<RoutingDeps, 'logger'>,
  eventId: string,
  tasks: number,
  vms: SleepResult | undefined,
): void {
  deps.logger.info(
    {
      ...{ event: 'account_erasure.stopped', eventId, tasks },
      ...{ vms: vms?.paused ?? null, vmsFailed: vms?.failed ?? null },
    },
    'stopped the work of an account under erasure',
  );
}

/**
 * Stop everything the user's agents are doing once the user asks to erase the account: signal each
 * unfinished task's workflow the reason `user` and cancel it (the workflow records status
 * 'cancelled' and task.cancelled); a workflow that is gone gets its task closed here. This only ends
 * work in flight. It does not stop new work: agent-runtime has no account-status check of its own
 * (the wake handler and the task-seed path do not read the erasure request), so a wake or message
 * that arrives after the event can still start a task unless an upstream gate refuses it. Gating
 * task creation is a separate change. Only tasks with a workflow are cancelled: a task with
 * `workflow_id IS NULL` is skipped. A cancel that fails is logged and not retried, as for
 * task.cancel_requested; a database error throws and the subscriber retries the event. Tasks are
 * read under the event's user, so no other user's task is touched. A cancelled erasure request does
 * not bring the cancelled tasks back.
 *
 * Then every running VM of the user's agents is paused (not deleted: the same RUNNING to PAUSED step
 * the idle loop takes, `account-erasure-vms.ts`), so no program keeps running. A VM that cannot be
 * paused (still starting, computer-runtime error or timeout) never throws: it is alerted
 * (`account_erasure.vm_pause_failed`) and the event completes, because a retried event would hold
 * the cursor and delay every later erasure request. The task cancels come first and are idempotent.
 * A request the user cancelled meanwhile still stops the VMs they own: the next task or login wakes
 * them again.
 * @param deps - routing dependencies.
 * @param row - the account.erasure_requested event.
 * @param computer - computer-runtime client; unset (COMPUTER_URL not configured) leaves the VMs.
 * @returns true: the event is complete, so a replay of it is skipped (skipHandledReplays).
 */
export async function handleAccountErasureRequested(
  deps: RoutingDeps,
  row: EventRow,
  computer?: ErasureComputerClient,
): Promise<boolean> {
  let after = '';
  let total = 0;
  for (;;) {
    const page = await withUserContext(deps.pool, row.user_id, (c) =>
      c.query<OpenTask>(SELECT_OPEN_TASKS, [row.user_id, after]),
    );
    const last = page.rows[page.rows.length - 1];
    if (last === undefined) break;
    await cancelAll(deps, row.user_id, page.rows, 'user');
    total += page.rows.length;
    after = last.id;
  }
  const vms = await sleepAgentVms(deps, computer, row.user_id);
  logStopped(deps, row.id, total, vms);
  return true;
}

/**
 * Create the account.erasure_requested subscriber: when a user asks to erase the account, cancel
 * every unfinished task of the user and pause their running VMs. The cursor starts at "now", so a request from before this
 * subscriber existed (possibly cancelled long ago) cancels nothing.
 * @param deps - pool, LISTEN client factory, clients, logger and the optional computer-runtime client.
 * @returns start/stop/drain controls.
 */
export function createAccountErasureSubscriber(
  deps: SubscriberDeps & { computer?: ErasureComputerClient },
): Subscriber {
  // A brand-new cursor starts at "now": requests filed before this router existed are not replayed.
  return createEventSubscriberFromNow(deps, {
    cursorName: ACCOUNT_ERASURE_CURSOR_NAME,
    selectSql: SELECT_REQUESTS,
    types: [EVENT_TYPES.accountErasureRequested],
    handle: (routing, row) => handleAccountErasureRequested(routing, row, deps.computer),
    skipHandledReplays: true,
  });
}
