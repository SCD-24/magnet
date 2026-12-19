import { latestAgentThread, withUserContext } from '@magnet/db';
import { EVENT_TYPES, RESTORE_FELL_BACK_EVENT } from '@magnet/runtime-contracts';
import type { ThreadComputerRestartedPayload } from '@magnet/runtime-contracts';
import { z } from 'zod';
import { orSkip } from './routing.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { createEventSubscriberFromNow, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';

/** Default cursor name of the restart-notice subscriber. */
export const RESTORE_FELL_BACK_CURSOR_NAME = 'restore-fell-back-notice';

/** Longest reason accepted (the producer's names are far shorter). */
const MAX_REASON_CHARS = 64;

/** A ULID, as the producer schema (restoreFellBackSchema) checks it. */
const ulid = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

/** The reason of the routine identity renewal; every other reason is an unexpected loss. */
const ROUTINE_REASON = 'identity_renewal';

/**
 * Tolerant consumer schema of computer.restore_fell_back: `reason` is any short string, so a
 * reason added by a newer computer-runtime still gets the (safe) fallback notice. The producer
 * schema (restoreFellBackSchema) stays closed. `agent_id` is null if and only if the VM is shared.
 */
const payloadSchema = z
  .object({
    vm_id: ulid,
    reason: z.string().min(1).max(MAX_REASON_CHARS),
    kind: z.enum(['shared', 'isolated']),
    agent_id: ulid.nullable(),
  })
  .refine((p) => (p.kind === 'shared') === (p.agent_id === null));

const SELECT_RESTORE_FELL_BACK = selectEventsSql(RESTORE_FELL_BACK_EVENT, 'system');

/** The user's agents, read under the user's tenant context (a shared VM serves all of them). */
const SELECT_AGENTS = 'SELECT id::text AS id FROM registry.agent WHERE owner_id = $1 ORDER BY id';

/**
 * One notice per (user, thread, source event): the partial unique index of migration 0342 makes a
 * replay, or a second runtime handling the same event, insert nothing.
 */
const INSERT_NOTICE = `INSERT INTO event_log.event
    (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, NULL, '${EVENT_TYPES.threadComputerRestarted}', $3, now(), $4, 'agent-runtime', 'system')
  ON CONFLICT (user_id, (payload->>'threadId'), (payload->>'sourceEventId'))
    WHERE type = '${EVENT_TYPES.threadComputerRestarted}' DO NOTHING`;

/** Log a skip (ids only, never the payload) and report the event complete: a replay cannot do more. */
function skip(deps: RoutingDeps, event: string, row: EventRow, agentId?: string): true {
  deps.logger.warn({ event, eventId: row.id, agentId }, 'skipping restart notice');
  return true;
}

/** The notice kind of a reason: the routine renewal is `routine`, anything else `fallback`. */
export function noticeKind(reason: string): ThreadComputerRestartedPayload['kind'] {
  return reason === ROUTINE_REASON ? 'routine' : 'fallback';
}

/** The agents whose desktop restarted: the VM's agent, or every agent of the user if shared. */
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
    // The registry reports an archived, deleted or another user's agent as NotFound.
    const known = await orSkip(deps.agents.getAgent({ userId: row.user_id, agentId: id }));
    if (known === undefined) skip(deps, 'restore_fell_back.no_agent', row, id);
    else found.push(known);
  }
  return found;
}

/** Append the notice to the agent's latest non-archived 1:1 thread, when it has one. */
async function notify(
  deps: RoutingDeps,
  row: EventRow,
  agentId: string,
  kind: ThreadComputerRestartedPayload['kind'],
): Promise<void> {
  await withUserContext(deps.pool, row.user_id, async (c) => {
    // The thread the web app opens for the agent: the newest listed thread that is not archived.
    const threadId = await latestAgentThread(c, row.user_id, agentId);
    if (threadId === null) {
      skip(deps, 'restore_fell_back.no_thread', row, agentId);
      return;
    }
    // Both ids come from the source row and the chosen thread, never from the payload.
    const payload: ThreadComputerRestartedPayload = { threadId, kind, sourceEventId: row.id };
    await c.query(INSERT_NOTICE, [deps.newId(), agentId, JSON.stringify(payload), row.user_id]);
  });
}

/**
 * Tell the user, in the chat of each agent whose computer restarted, that it did. Isolated VM:
 * that agent's latest thread only. Shared VM: every agent's latest thread. Never creates a thread;
 * an agent with none (or only archived ones) is skipped. One failing agent is logged (ids only)
 * and does not stop the others. Idempotent per event and thread.
 * @param deps - routing dependencies.
 * @param row - the computer.restore_fell_back event.
 * @returns true: the event is complete, so a replay of it is skipped (skipHandledReplays).
 */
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

/**
 * Create the computer.restore_fell_back subscriber: one notice per agent thread per cold boot.
 * A brand-new cursor starts at "now": earlier events are not replayed.
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
export function createRestoreFellBackSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriberFromNow(deps, {
    cursorName: RESTORE_FELL_BACK_CURSOR_NAME,
    selectSql: SELECT_RESTORE_FELL_BACK,
    types: [RESTORE_FELL_BACK_EVENT],
    handle: handleRestoreFellBack,
    skipHandledReplays: true,
  });
}
