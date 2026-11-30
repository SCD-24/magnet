import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import { z } from 'zod';
import { alreadyWoken, recordWakeHeld, wakeAgent } from './agent-wake.js';
import { forEachConcurrently } from './concurrently.js';
import { guardErrorCode } from './guard-error.js';
import {
  abandonHeldWakes,
  replayHeldWakes,
  skippingMissingVersion,
  userPauseOf,
} from './room-pause-replay.js';
import {
  clearedByGuard,
  droppedPayload,
  parentOf,
  replySchema,
  staleCheckOf,
  wakeWithHandle,
} from './room-reply-subscriber.js';
import type { Reply, Target } from './room-reply-subscriber.js';
import type { EventRow, RoutingDeps } from './routing.js';

/**
 * Wake the agents a room pause held, once the user resumes it.
 *
 * A user pause (room.paused, platform-api) held wakes as room.wake_held rows (room-pause-state.ts).
 * Its resume names the room.paused event as its correlationId: every held source event is read
 * at handling time and handed, in the order the events occurred, once each, to the handler of the
 * subscriber that first routed it. Task keys (source event, agent) keep that idempotent, and the
 * handler derives hop, taint and Guard request id from the source event as it did the first time.
 *
 * A loop-guard pause (#412) is resumed when the user presses Continue:
 * Platform API records one room.pause_resumed event per pause (room-pauses.ts). For each of its
 * resumedAgentIds this finds the reply whose @mention the hop limit held, re-checks that the room
 * and the member still stand, asks the Policy Guard exactly as a live mention does (a tainted reply
 * is held for approval) and wakes the member through wakeAgent at hop 0, in a new conversation
 * whose correlation id is the resume event's id. The resume event is the wake's source event, so
 * (resume event id, agent id) is the task's idempotency key and the Guard request id: a replayed
 * event never wakes twice. The woken task stays requested by `agent:<sender>`, never by the user.
 */

/** The part of a room.pause_resumed payload the runtime acts on. */
const resumedSchema = z.object({
  threadId: z.string().min(1),
  correlationId: z.string().min(1),
  resumedAgentIds: z.array(z.string().min(1)),
});
type Resume = z.infer<typeof resumedSchema>;

/**
 * The latest agent.reply of the paused chain whose @mention of $4 the hop limit held: the reply a
 * hop_limit drop row references, the agent named as its recipient or among its heldAgentIds.
 */
const SELECT_MENTION = `SELECT r.id, r.user_id, r.payload FROM event_log.event d
  JOIN event_log.event r ON r.id = d.payload->>'messageId' AND r.user_id = d.user_id
    AND r.type = '${EVENT_TYPES.agentReply}' AND r.trust = 'untrusted'
  WHERE d.type = '${EVENT_TYPES.agentMessageDropped}' AND d.trust = 'system'
    AND d.source = 'agent-runtime' AND d.user_id = $1 AND d.payload->>'reason' = 'hop_limit'
    AND d.payload->>'threadId' = $2 AND d.payload->>'correlationId' = $3
    AND (d.payload->>'recipientAgentId' = $4 OR d.payload->'heldAgentIds' @> jsonb_build_array($4::text))
  ORDER BY d.id DESC LIMIT 1`;

/** The mention a resumed agent was held on. */
interface HeldMention {
  replyRow: EventRow;
  reply: Reply;
}

/**
 * Whether an event row is a room.pause_resumed event. Only queries that select the `type` column
 * yield rows that carry it; any other row is not one.
 * @param row - an event row.
 */
export function isPauseResumed(row: EventRow): boolean {
  return (row as EventRow & { type?: unknown }).type === EVENT_TYPES.roomPauseResumed;
}

/** The resume an event records; undefined (logged) when its payload is not one. */
function resumeOf(deps: RoutingDeps, row: EventRow): Resume | undefined {
  const parsed = resumedSchema.safeParse(row.payload);
  if (parsed.success) return parsed.data;
  deps.logger.warn({ event: 'room.pause_resume_invalid', eventId: row.id }, 'invalid resume event');
  return undefined;
}

/** The reply whose mention of `agentId` the paused chain held; undefined when none is found. */
async function heldMentionOf(
  deps: RoutingDeps,
  row: EventRow,
  resume: Resume,
  agentId: string,
): Promise<HeldMention | undefined> {
  const params = [row.user_id, resume.threadId, resume.correlationId, agentId];
  const found = await withUserContext(deps.pool, row.user_id, (c) =>
    c.query<EventRow>(SELECT_MENTION, params),
  );
  const replyRow = found.rows[0];
  const parsed = replySchema.safeParse(replyRow?.payload);
  return replyRow === undefined || !parsed.success ? undefined : { replyRow, reply: parsed.data };
}

/** Log why a resumed agent is not woken. */
function skip(deps: RoutingDeps, row: EventRow, recipientAgentId: string, check: string): void {
  const what = { event: 'room.pause_resume_skipped', eventId: row.id, recipientAgentId, check };
  deps.logger.warn(what, 'resumed agent not woken');
}

/** The wake target of a resumed agent: hop 0 of a new conversation named by the resume event. */
function targetOf(row: EventRow, agentId: string): Target {
  return { agentId, hop: 0, correlationId: row.id };
}

/**
 * Wake one resumed agent, or log (never retry) why not: its mentioning reply is gone, the room is
 * gone or archived, the member was removed or deleted, or the sender's task is unknown. The Guard
 * is asked as for a live mention; a held wake is recorded and waits on its approval. A transient
 * Guard failure throws, so the event is retried.
 */
async function resumeAgent(
  deps: RoutingDeps,
  row: EventRow,
  resume: Resume,
  agentId: string,
): Promise<void> {
  const held = await heldMentionOf(deps, row, resume, agentId);
  if (held === undefined) return skip(deps, row, agentId, 'reply_not_found');
  const check = await staleCheckOf(deps, row, held.reply, agentId);
  if (check !== undefined) return skip(deps, row, agentId, check);
  const parent = await parentOf(deps, held.replyRow, held.reply);
  if (parent === undefined) return skip(deps, row, agentId, 'sender_task_gone');
  const target = targetOf(row, agentId);
  if (!(await clearedByGuard(deps, row, held.reply, target, parent.definitionVersion))) return;
  await wakeAgent(deps, await wakeWithHandle(deps, row, held.reply, target));
}

/**
 * Continue a chain the loop guard paused: wake each of the resume's resumedAgentIds (never its
 * skippedAgentIds), each at hop 0 with correlation id = the resume event id. Idempotent per
 * event and agent. A resumed agent with no active version is skipped with an alert in the room.
 */
export async function resumeLoopGuard(deps: RoutingDeps, row: EventRow): Promise<void> {
  const resume = resumeOf(deps, row);
  if (resume === undefined) return;
  const skipping = skippingMissingVersion(deps, () => resume.threadId);
  await forEachConcurrently(resume.resumedAgentIds, (agentId) =>
    resumeAgent(skipping, row, resume, agentId),
  );
}

/**
 * Handle a room.pause_resumed event. The resume of a user pause (its correlationId is a
 * room.paused event) replays every wake the pause held ({@link replayHeldWakes}); any other resume
 * continues a chain the loop guard paused ({@link resumeLoopGuard}).
 * @param deps - routing dependencies.
 * @param row - the room.pause_resumed event.
 */
export async function handlePauseResumed(deps: RoutingDeps, row: EventRow): Promise<void> {
  const pauseId = await userPauseOf(deps, row);
  if (pauseId !== undefined) return replayHeldWakes(deps, row, pauseId);
  return resumeLoopGuard(deps, row);
}

/**
 * Wake one agent of a resume whose wake the Guard held, after its approval was granted: the same
 * checks and proposal (same request id, so the Guard answers ALLOW from the approval) as the
 * resume itself. An agent the resume did not name is never woken; one with no active version is
 * skipped with an alert in the room.
 * @param deps - routing dependencies.
 * @param row - the room.pause_resumed event the held wake came from.
 * @param agentId - the held recipient.
 */
export async function wakeApprovedResume(
  deps: RoutingDeps,
  row: EventRow,
  agentId: string,
): Promise<void> {
  const resume = resumeOf(deps, row);
  if (resume === undefined || !resume.resumedAgentIds.includes(agentId)) return;
  const skipping = skippingMissingVersion(deps, () => resume.threadId);
  await resumeAgent(skipping, row, resume, agentId);
}

/**
 * Give up on a loop-guard resume whose Guard call kept failing: every resumed agent not yet woken
 * gets a guard_unavailable note, so the wake fails closed (nobody is woken) and the cursor moves
 * on. An agent already noted for this resume (held or denied) keeps that note. Throws when it
 * cannot record, so the event is retried rather than lost.
 */
export async function abandonLoopGuard(
  deps: RoutingDeps,
  row: EventRow,
  error: unknown,
): Promise<void> {
  const resume = resumeOf(deps, row);
  if (resume === undefined) return;
  const what = {
    event: 'room.pause_resume_abandoned',
    eventId: row.id,
    code: guardErrorCode(error),
  };
  deps.logger.warn(what, 'resumed wakes dropped: policy guard unavailable');
  await forEachConcurrently(resume.resumedAgentIds, async (agentId) => {
    if (await alreadyWoken(deps, row, agentId)) return;
    const held = await heldMentionOf(deps, row, resume, agentId);
    if (held === undefined) return;
    const why = { reason: 'guard_unavailable' as const, limit: 0 };
    await recordWakeHeld(deps, droppedPayload(row, held.reply, targetOf(row, agentId), why));
  });
}

/**
 * Give up on a resume whose Guard call kept failing. A user pause's resume gives up only on the
 * held source that kept failing, with an alert per agent, and goes on replaying the others
 * ({@link abandonHeldWakes}); a loop-guard resume notes its agents ({@link abandonLoopGuard}).
 * Throws when it cannot record, so the event is retried rather than lost.
 * @param deps - routing dependencies.
 * @param row - the room.pause_resumed event.
 * @param error - the Guard failure that exhausted the retries.
 */
export async function abandonPauseResumed(
  deps: RoutingDeps,
  row: EventRow,
  error: unknown,
): Promise<void> {
  const pauseId = await userPauseOf(deps, row);
  if (pauseId !== undefined) return abandonHeldWakes(deps, row, pauseId, error);
  return abandonLoopGuard(deps, row, error);
}
