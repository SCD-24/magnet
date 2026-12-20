import { latestAgentThread, withUserContext } from '@magnet/db';
import { EVENT_TYPES, RESTORE_FELL_BACK_EVENT } from '@magnet/runtime-contracts';
import type { ThreadComputerRestartedPayload } from '@magnet/runtime-contracts';
import { z } from 'zod';
import { orSkip } from './routing.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { createEventSubscriberFromNow, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';

export const RESTORE_FELL_BACK_CURSOR_NAME = 'restore-fell-back-notice';

const MAX_REASON_CHARS = 64;

const ulid = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

const ROUTINE_REASON = 'identity_renewal';

const payloadSchema = z
  .object({
    vm_id: ulid,
    reason: z.string().min(1).max(MAX_REASON_CHARS),
    kind: z.enum(['shared', 'isolated']),
    agent_id: ulid.nullable(),
  })
  .refine((p) => (p.kind === 'shared') === (p.agent_id === null));

const SELECT_RESTORE_FELL_BACK = selectEventsSql(RESTORE_FELL_BACK_EVENT, 'system');

const SELECT_AGENTS = 'SELECT id::text AS id FROM registry.agent WHERE owner_id = $1 ORDER BY id';

const INSERT_NOTICE = `INSERT INTO event_log.event
    (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, NULL, '${EVENT_TYPES.threadComputerRestarted}', $3, now(), $4, 'agent-runtime', 'system')
  ON CONFLICT (user_id, (payload->>'threadId'), (payload->>'sourceEventId'))
    WHERE type = '${EVENT_TYPES.threadComputerRestarted}' DO NOTHING`;

function skip(deps: RoutingDeps, event: string, row: EventRow, agentId?: string): true {
  deps.logger.warn({ event, eventId: row.id, agentId }, 'skipping restart notice');
  return true;
}

export function noticeKind(reason: string): ThreadComputerRestartedPayload['kind'] {
  return reason === ROUTINE_REASON ? 'routine' : 'fallback';
}

async function targetAgents(
  deps: RoutingDeps,
  row: EventRow,
  agentId: string | null,
): Promise<string[]> {
  const ids =
    agentId === null
      ? (
          await withUserContext(deps.pool, row.user_id, (c) =>
            c.query<{ id: string }>(SELECT_AGENTS, [row.user_id]),
          )
        ).rows.map((r) => r.id)
      : [agentId];
  const found: string[] = [];
  for (const id of ids) {
    const known = await orSkip(deps.agents.getAgent({ userId: row.user_id, agentId: id }));
    if (known === undefined) skip(deps, 'restore_fell_back.no_agent', row, id);
    else found.push(known);
  }
  return found;
}

async function notify(
  deps: RoutingDeps,
  row: EventRow,
  agentId: string,
  kind: ThreadComputerRestartedPayload['kind'],
): Promise<void> {
  await withUserContext(deps.pool, row.user_id, async (c) => {
    const threadId = await latestAgentThread(c, row.user_id, agentId);
    if (threadId === null) {
      skip(deps, 'restore_fell_back.no_thread', row, agentId);
      return;
    }
    const payload: ThreadComputerRestartedPayload = { threadId, kind, sourceEventId: row.id };
    await c.query(INSERT_NOTICE, [deps.newId(), agentId, JSON.stringify(payload), row.user_id]);
  });
}

export async function handleRestoreFellBack(deps: RoutingDeps, row: EventRow): Promise<boolean> {
  const parsed = payloadSchema.safeParse(row.payload);
  if (!parsed.success) return skip(deps, 'restore_fell_back.invalid', row);
  const { reason, agent_id: agentId } = parsed.data;
  const kind = noticeKind(reason);
  for (const target of await targetAgents(deps, row, agentId)) {
    try {
      await notify(deps, row, target, kind);
    } catch (error) {
      deps.logger.error(
        { event: 'restore_fell_back.notice_failed', eventId: row.id, agentId: target, err: error },
        'restart notice failed',
      );
    }
  }
  return true;
}

export function createRestoreFellBackSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriberFromNow(deps, {
    cursorName: RESTORE_FELL_BACK_CURSOR_NAME,
    selectSql: SELECT_RESTORE_FELL_BACK,
    types: [RESTORE_FELL_BACK_EVENT],
    handle: handleRestoreFellBack,
    skipHandledReplays: true,
  });
}
