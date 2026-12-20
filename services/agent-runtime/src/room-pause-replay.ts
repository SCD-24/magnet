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

const REPLAY_SUBSCRIBER = 'room-pause-replay';

const correlationSchema = z.object({ correlationId: z.string().min(1) });

const SELECT_USER_PAUSE = `SELECT id FROM event_log.event
  WHERE id = $1 AND user_id = $2 AND type = '${EVENT_TYPES.roomPaused}' AND trust = 'user'
    AND source = 'platform-api'`;

const SELECT_HELD_SOURCES = `SELECT s.id, s.user_id, s.payload, s.type, s.trust, s.source
  FROM event_log.event s
  WHERE s.user_id = $1 AND s.id IN (SELECT h.payload->>'sourceEventId' FROM event_log.event h
    WHERE h.user_id = $1 AND h.type = '${EVENT_TYPES.roomWakeHeld}' AND h.trust = 'system'
      AND h.source = 'agent-runtime' AND h.payload->>'pauseId' = $2)
  ORDER BY s.id`;

const SELECT_HELD_WAKES = `SELECT w.payload->>'sourceEventId' AS source_event_id,
    w.payload->>'agentId' AS agent_id, w.payload->>'roomId' AS room_id
  FROM event_log.event w
  WHERE w.user_id = $1 AND w.type = '${EVENT_TYPES.roomWakeHeld}' AND w.trust = 'system'
    AND w.source = 'agent-runtime' AND w.payload->>'pauseId' = $2
  ORDER BY w.id`;

type SourceRow = EventRow & { type: string; trust: string; source: string };

interface HeldWakeRow {
  source_event_id: string;
  agent_id: string;
  room_id: string;
}

interface Held {
  sources: SourceRow[];
  pending: Map<string, HeldWake[]>;
}

interface Replayer {
  trust: string;
  source?: string;
  handle(deps: RoutingDeps, row: EventRow): Promise<unknown>;
  notesMissingVersion?: true;
}

function replayWorkItem(deps: RoutingDeps, row: EventRow): Promise<boolean> {
  const limits = deps.workItemWakeLimits ?? DEFAULT_WORK_ITEM_WAKE_LIMITS;
  const budget = createWorkItemWakeBudget({
    ...{ limits, newId: deps.newId },
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });
  return handleWorkItemTransition({ ...deps, budget }, row);
}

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
    [EVENT_TYPES.roomPauseResumed]: {
      ...{ trust: 'user', source: 'platform-api' },
      handle: resumeLoopGuard,
    },
  };
}

function replayerOf(deps: RoutingDeps, row: SourceRow): Replayer | undefined {
  const replayer = replayers()[row.type];
  if (replayer?.trust === row.trust && (replayer.source ?? row.source) === row.source) {
    return replayer;
  }
  const what = { event: 'room.pause_replay_skipped', eventId: row.id, type: row.type };
  deps.logger.warn(what, 'held source event not replayed');
  return undefined;
}

function alertSkipped(deps: RoutingDeps, row: EventRow, fields: Record<string, string>): void {
  const what = { event: 'room.pause_replay_skipped', eventId: row.id, ...fields };
  deps.logger.warn(what, 'held wake not replayed');
  alertsOf(deps).record(EVENT_ABANDONED_ALERT, {
    ...{ subscriber: REPLAY_SUBSCRIBER, eventId: row.id, userId: row.user_id },
    ...{ attempts: 1, ageMs: 0, ...fields },
  });
}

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

export async function userPauseOf(deps: RoutingDeps, row: EventRow): Promise<string | undefined> {
  const parsed = correlationSchema.safeParse(row.payload);
  if (!parsed.success) return undefined;
  const params = [parsed.data.correlationId, row.user_id];
  const found = await withUserContext(deps.pool, row.user_id, (c) =>
    c.query<{ id: string }>(SELECT_USER_PAUSE, params),
  );
  return found.rows[0]?.id;
}

function pendingOf(wakes: readonly HeldWakeRow[], replayed: Set<string>): Map<string, HeldWake[]> {
  const pending = new Map<string, HeldWake[]>();
  for (const w of wakes) {
    if (replayed.has(wakeKey(w.source_event_id, w.agent_id))) continue;
    const wake = { sourceEventId: w.source_event_id, agentId: w.agent_id, roomId: w.room_id };
    pending.set(w.source_event_id, [...(pending.get(w.source_event_id) ?? []), wake]);
  }
  return pending;
}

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

function replayDeps(deps: RoutingDeps, held: Held, replayer: Replayer): RoutingDeps {
  const roomOf = (row: EventRow, agentId: string) =>
    held.pending.get(row.id)?.find((w) => w.agentId === agentId)?.roomId;
  const only = {
    ...deps,
    replayHeld: (row: EventRow, id: string) => roomOf(row, id) !== undefined,
  };
  return replayer.notesMissingVersion === true ? only : skippingMissingVersion(only, roomOf);
}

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
