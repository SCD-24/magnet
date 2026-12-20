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

export const ACCOUNT_ERASURE_CURSOR_NAME = 'account-erasure-router';

const SELECT_REQUESTS = selectEventsSql(
  EVENT_TYPES.accountErasureRequested,
  'user',
  'platform-api',
);

const PAGE_SIZE = 200;

const SELECT_OPEN_TASKS = `SELECT t.id, t.workflow_id, t.owner_agent_id::text AS agent_id,
    ce.payload->>'threadId' AS thread_id
  FROM runtime.task t
  LEFT JOIN event_log.event ce ON ce.task_id = t.id AND ce.type = '${EVENT_TYPES.taskCreated}'
  WHERE t.user_id::text = $1 AND t.id > $2 AND t.workflow_id IS NOT NULL
    AND t.status IN (${UNFINISHED_LIST})
  ORDER BY t.id LIMIT ${String(PAGE_SIZE)}`;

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

export function createAccountErasureSubscriber(
  deps: SubscriberDeps & { computer?: ErasureComputerClient },
): Subscriber {
  return createEventSubscriberFromNow(deps, {
    cursorName: ACCOUNT_ERASURE_CURSOR_NAME,
    selectSql: SELECT_REQUESTS,
    types: [EVENT_TYPES.accountErasureRequested],
    handle: (routing, row) => handleAccountErasureRequested(routing, row, deps.computer),
    skipHandledReplays: true,
  });
}
