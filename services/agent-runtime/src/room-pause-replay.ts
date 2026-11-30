import { withUserContext } from '@magnet/db';
import {
  DEFAULT_WORK_ITEM_WAKE_LIMITS,
  EVENT_TYPES,
  KEEP_AWAKE_CHECK_DUE_EVENT,
  PROGRAMS_RESTORED_EVENT,
  WAKE_FIRED_EVENT,
} from '@magnet/runtime-contracts';
import { z } from 'zod';
import { handleAgentMessage } from './agent-message-subscriber.js';
import { alreadyWoken } from './agent-wake.js';
import { EVENT_ABANDONED_ALERT, alertsOf, guardErrorCode } from './guard-error.js';
import { handleKeepAwakeCheck } from './keep-awake-check-subscriber.js';
import { handleProgramsRestored } from './programs-restored-subscriber.js';
import { resumeLoopGuard } from './room-pause-resume.js';
import { markReplayed, replayedOf, wakeKey } from './room-pause-replayed.js';
import type { HeldWake } from './room-pause-replayed.js';
import { handleReply } from './room-reply-subscriber.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { abandonedWakeFields } from './routing-version.js';
import type { MissingActiveVersionError } from './routing-version.js';
import { handleMessage } from './subscriber.js';
import { handleWakeFired } from './wake-fired-subscriber.js';
import { createWorkItemWakeBudget } from './work-item-wake-budget.js';
import { handleWorkItemTransition } from './work-item-subscriber.js';

/**
 * The replay of a user pause's held wakes (room-pause-resume.ts routes its resume here).
 *
 * Each held wake (source event, agent) is replayed once: only the agents the pause held are woken
 * (deps.replayHeld), and a wake whose replay finished is recorded (room-pause-replayed.ts), so a
 * resume read again replays only what is left. A wake that can never run is skipped for that
 * agent, visibly, and the replay goes on with the next held source: an agent with no active
 * version gets an agent_wake.event_abandoned alert (shown in the room, as for a live message),
 * and a held source event that is gone is alerted too. Anything else that fails throws, so the
 * resume is retried from the first wake not yet replayed, and the order holds.
 */

/** The subscriber name the replay's abandoned-wake alerts carry. */
const REPLAY_SUBSCRIBER = 'room-pause-replay';

/** The part of a room.pause_resumed payload a user pause's resume is told by. */
const correlationSchema = z.object({ correlationId: z.string().min(1) });

/** The user pause a resume names: a room.paused event recorded by Platform API. */
const SELECT_USER_PAUSE = `SELECT id FROM event_log.event
  WHERE id = $1 AND user_id = $2 AND type = '${EVENT_TYPES.roomPaused}' AND trust = 'user'
    AND source = 'platform-api'`;

/** The source events a pause held, oldest first; one row per event however many agents it held. */
const SELECT_HELD_SOURCES = `SELECT s.id, s.user_id, s.payload, s.type, s.trust, s.source
  FROM event_log.event s
  WHERE s.user_id = $1 AND s.id IN (SELECT h.payload->>'sourceEventId' FROM event_log.event h
    WHERE h.user_id = $1 AND h.type = '${EVENT_TYPES.roomWakeHeld}' AND h.trust = 'system'
      AND h.source = 'agent-runtime' AND h.payload->>'pauseId' = $2)
  ORDER BY s.id`;

/** The wakes a pause held: one row per (source event, agent). */
const SELECT_HELD_WAKES = `SELECT w.payload->>'sourceEventId' AS source_event_id,
    w.payload->>'agentId' AS agent_id, w.payload->>'roomId' AS room_id
  FROM event_log.event w
  WHERE w.user_id = $1 AND w.type = '${EVENT_TYPES.roomWakeHeld}' AND w.trust = 'system'
    AND w.source = 'agent-runtime' AND w.payload->>'pauseId' = $2
  ORDER BY w.id`;

/** A held source event as read back. */
type SourceRow = EventRow & { type: string; trust: string; source: string };

/** One held wake as read back. */
interface HeldWakeRow {
  source_event_id: string;
  agent_id: string;
  room_id: string;
}

/** What a resume replays: the held source events with a wake not yet replayed, oldest first. */
interface Held {
  sources: SourceRow[];
  /** The held wakes not yet replayed, by source event id. */
  pending: Map<string, HeldWake[]>;
}

/** How one type of source event is replayed, as its own subscriber handles it. */
interface Replayer {
  trust: string;
  /** Required source, where the original subscriber pins one. */
  source?: string;
  handle(deps: RoutingDeps, row: EventRow): Promise<unknown>;
  /** The handler notes an agent with no active version itself (no_active_version), per recipient. */
  notesMissingVersion?: true;
}

/** The work-item handler with the budget the work-item subscriber runs under. */
function replayWorkItem(deps: RoutingDeps, row: EventRow): Promise<boolean> {
  const limits = deps.workItemWakeLimits ?? DEFAULT_WORK_ITEM_WAKE_LIMITS;
  const budget = createWorkItemWakeBudget({
    ...{ limits, newId: deps.newId },
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });
  return handleWorkItemTransition({ ...deps, budget }, row);
}

/** Every wake source a pause can hold, by event type. Built on use: the handlers' modules import this one's. */
function replayers(): Record<string, Replayer> {
  return {
    [EVENT_TYPES.messageReceived]: { trust: 'user', handle: handleMessage },
    [EVENT_TYPES.agentReply]: { trust: 'untrusted', handle: handleReply },
    [EVENT_TYPES.agentMessage]: { trust: 'untrusted', handle: handleAgentMessage },
    [EVENT_TYPES.workItemTransitioned]: {
      ...{ trust: 'system', source: 'agent-runtime', notesMissingVersion: true },
      handle: replayWorkItem,
    },
    [WAKE_FIRED_EVENT]: { trust: 'system', handle: handleWakeFired },
    [KEEP_AWAKE_CHECK_DUE_EVENT]: { trust: 'system', handle: handleKeepAwakeCheck },
    [PROGRAMS_RESTORED_EVENT]: { trust: 'system', handle: handleProgramsRestored },
    // A chain Continue held by the pause: replayed as the loop-guard resume it is.
    [EVENT_TYPES.roomPauseResumed]: {
      ...{ trust: 'user', source: 'platform-api' },
      handle: resumeLoopGuard,
    },
  };
}

/** The replayer of a held source event; undefined (logged) for one no wake subscriber reads. */
function replayerOf(deps: RoutingDeps, row: SourceRow): Replayer | undefined {
  const replayer = replayers()[row.type];
  if (replayer?.trust === row.trust && (replayer.source ?? row.source) === row.source) {
    return replayer;
  }
  const what = { event: 'room.pause_replay_skipped', eventId: row.id, type: row.type };
  deps.logger.warn(what, 'held source event not replayed');
  return undefined;
}

/** Log and alert (never throw) one wake the replay skips for good; `fields` names the agent. */
function alertSkipped(deps: RoutingDeps, row: EventRow, fields: Record<string, string>): void {
  const what = { event: 'room.pause_replay_skipped', eventId: row.id, ...fields };
  deps.logger.warn(what, 'held wake not replayed');
  alertsOf(deps).record(EVENT_ABANDONED_ALERT, {
    ...{ subscriber: REPLAY_SUBSCRIBER, eventId: row.id, userId: row.user_id },
    ...{ attempts: 1, ageMs: 0, ...fields },
  });
}

/**
 * Deps under which a wake whose agent has no active version is skipped instead of thrown: a wake
 * `threadOf` names (one the pause held, or a resumed agent) is alerted unless its task already
 * exists; any other is only logged. Every other error still throws.
 * @param deps - routing dependencies.
 * @param threadOf - the thread a skipped wake is shown in; undefined for a wake nobody held.
 */
export function skippingMissingVersion(
  deps: RoutingDeps,
  threadOf: (row: EventRow, agentId: string) => string | undefined,
): RoutingDeps {
  const onMissingVersion = async (row: EventRow, error: MissingActiveVersionError) => {
    const threadId = threadOf(row, error.agentId);
    if (threadId === undefined || (await alreadyWoken(deps, row, error.agentId))) {
      const what = { event: 'room.pause_replay_unheld', eventId: row.id, agentId: error.agentId };
      return void deps.logger.info(what, 'agent has no active version: wake not replayed');
    }
    alertSkipped(deps, row, abandonedWakeFields(error, { threadId }));
  };
  return { ...deps, onMissingVersion };
}

/**
 * The user pause a room.pause_resumed event resumes: its correlationId names a room.paused event.
 * @param deps - routing dependencies.
 * @param row - the room.pause_resumed event.
 * @returns the room.paused event id; undefined for a loop-guard resume.
 */
export async function userPauseOf(deps: RoutingDeps, row: EventRow): Promise<string | undefined> {
  const parsed = correlationSchema.safeParse(row.payload);
  if (!parsed.success) return undefined;
  const params = [parsed.data.correlationId, row.user_id];
  const found = await withUserContext(deps.pool, row.user_id, (c) =>
    c.query<{ id: string }>(SELECT_USER_PAUSE, params),
  );
  return found.rows[0]?.id;
}

/** The held wakes not yet replayed, by source event id, in the order they were held. */
function pendingOf(wakes: readonly HeldWakeRow[], replayed: Set<string>): Map<string, HeldWake[]> {
  const pending = new Map<string, HeldWake[]>();
  for (const w of wakes) {
    if (replayed.has(wakeKey(w.source_event_id, w.agent_id))) continue;
    const wake = { sourceEventId: w.source_event_id, agentId: w.agent_id, roomId: w.room_id };
    pending.set(w.source_event_id, [...(pending.get(w.source_event_id) ?? []), wake]);
  }
  return pending;
}

/** Alert and finish (dropping them from `pending`) the held wakes whose source event is gone. */
async function skipGone(
  ...[deps, row, pauseId, sources, pending]: [
    RoutingDeps,
    EventRow,
    string,
    SourceRow[],
    Held['pending'],
  ]
): Promise<void> {
  const found = new Set(sources.map((s) => s.id));
  for (const [id, wakes] of [...pending].filter(([sourceId]) => !found.has(sourceId))) {
    const gone = { id, user_id: row.user_id, payload: null };
    for (const w of wakes) {
      alertSkipped(deps, gone, { code: 'source_missing', agentId: w.agentId, threadId: w.roomId });
    }
    await markReplayed(deps, row.user_id, pauseId, wakes);
    pending.delete(id);
  }
}

/**
 * What the pause held and is not yet replayed, read now (every hold committed before the resume
 * did). A held wake whose source event is gone is alerted and finished here.
 */
async function heldOf(deps: RoutingDeps, row: EventRow, pauseId: string): Promise<Held> {
  const params = [row.user_id, pauseId];
  const [sources, wakes, replayed] = await withUserContext(deps.pool, row.user_id, async (c) => {
    const s = await c.query<SourceRow>(SELECT_HELD_SOURCES, params);
    const w = await c.query<HeldWakeRow>(SELECT_HELD_WAKES, params);
    return [s.rows, w.rows, await replayedOf(c, row.user_id, pauseId)] as const;
  });
  const pending = pendingOf(wakes, replayed);
  await skipGone(deps, row, pauseId, sources, pending);
  return { sources: sources.filter((s) => pending.has(s.id)), pending };
}

/**
 * The deps one held source is replayed under: only the agents the pause held for it and not yet
 * replayed may be woken, and a missing active version is skipped ({@link skippingMissingVersion}).
 */
function replayDeps(deps: RoutingDeps, held: Held, replayer: Replayer): RoutingDeps {
  const roomOf = (row: EventRow, agentId: string) =>
    held.pending.get(row.id)?.find((w) => w.agentId === agentId)?.roomId;
  const only = {
    ...deps,
    replayHeld: (row: EventRow, id: string) => roomOf(row, id) !== undefined,
  };
  return replayer.notesMissingVersion === true ? only : skippingMissingVersion(only, roomOf);
}

/**
 * Replay a user pause's held wakes not yet replayed: each held source event, oldest first, once,
 * through its own subscriber's handler, waking only the agents the pause held for it; then its
 * wakes are recorded as replayed. One at a time, so the order holds. A wake that can never run is
 * skipped visibly (above); any other failure throws and the resume is retried from that source. A
 * source held again meanwhile, by a newer pause, is recorded under that pause and waits for its
 * resume.
 * @param deps - routing dependencies.
 * @param row - the room.pause_resumed event.
 * @param pauseId - the room.paused event it resumes.
 */
export async function replayHeldWakes(
  deps: RoutingDeps,
  row: EventRow,
  pauseId: string,
): Promise<void> {
  const held = await heldOf(deps, row, pauseId);
  if (held.sources.length === 0) return;
  const what = { event: 'room.pause_replay', eventId: row.id, pauseId };
  deps.logger.info({ ...what, sources: held.sources.length }, 'replaying wakes held by the pause');
  for (const source of held.sources) {
    const replayer = replayerOf(deps, source);
    if (replayer !== undefined) await replayer.handle(replayDeps(deps, held, replayer), source);
    await markReplayed(deps, row.user_id, pauseId, held.pending.get(source.id) ?? []);
  }
}

/** Give up on one held source's wakes: each agent it has not woken is alerted in its room. */
async function giveUp(
  ...[deps, pauseId, source, wakes, error]: [RoutingDeps, string, SourceRow, HeldWake[], unknown]
): Promise<void> {
  const code = guardErrorCode(error);
  const what = { event: 'room.pause_replay_abandoned', eventId: source.id, pauseId, code };
  deps.logger.warn(what, 'held wake: policy guard unavailable');
  for (const w of wakes) {
    if (await alreadyWoken(deps, source, w.agentId)) continue;
    alertSkipped(deps, source, { code, agentId: w.agentId, threadId: w.roomId });
  }
  await markReplayed(deps, source.user_id, pauseId, wakes);
}

/**
 * Give up on the one held source whose Guard call kept failing: the replay stops at the first
 * source not yet replayed, so that is the one. Each of its agents not yet woken gets an
 * agent_wake.event_abandoned alert in its room (never deduplicated against an older note), and the
 * replay goes on with the sources after it, which are tried as usual: one that fails throws, and
 * its retries start over (subscriber.ts). Throws when it cannot record, so the resume is retried.
 * @param deps - routing dependencies.
 * @param row - the room.pause_resumed event.
 * @param pauseId - the room.paused event it resumes.
 * @param error - the Guard failure that exhausted the retries.
 */
export async function abandonHeldWakes(
  deps: RoutingDeps,
  row: EventRow,
  pauseId: string,
  error: unknown,
): Promise<void> {
  const held = await heldOf(deps, row, pauseId);
  const stuck = held.sources[0];
  if (stuck !== undefined) {
    await giveUp(deps, pauseId, stuck, held.pending.get(stuck.id) ?? [], error);
  }
  await replayHeldWakes(deps, row, pauseId);
}
