import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import type { RoutingDeps } from './routing.js';

/**
 * Which held wakes of a user pause the replay has finished (runtime.room_wake_replayed, 0281).
 *
 * A wake's row is written once its source event's replay returned, whatever it decided: woken,
 * held again by a newer pause, refused or skipped; or once the replay gave up on it. A resume read
 * again (cursor lookback, retry, restart) replays only the wakes without a row, so a finished
 * replay never runs again and a crashed one goes on where it stopped. A crash between a source's
 * replay and its row replays that source once more: its woken agents find their tasks.
 */

/** One wake a pause held: its source event, the agent and the room. */
export interface HeldWake {
  sourceEventId: string;
  agentId: string;
  roomId: string;
}

const SELECT_REPLAYED = `SELECT source_event_id, agent_id FROM runtime.room_wake_replayed
  WHERE user_id = $1 AND pause_id = $2`;

const INSERT_REPLAYED = `INSERT INTO runtime.room_wake_replayed
    (user_id, pause_id, source_event_id, agent_id, room_id)
  SELECT $1::text, $2::text, w.source_event_id, w.agent_id, w.room_id
  FROM unnest($3::text[], $4::text[], $5::text[]) AS w(source_event_id, agent_id, room_id)
  ON CONFLICT DO NOTHING`;

/** The key of one held wake: `${sourceEventId}:${agentId}`. */
export function wakeKey(sourceEventId: string, agentId: string): string {
  return `${sourceEventId}:${agentId}`;
}

/**
 * The wakes of the pause already replayed, by {@link wakeKey}.
 * @param c - a client inside the user's context.
 * @param userId - tenant id.
 * @param pauseId - the room.paused event.
 */
export async function replayedOf(
  c: pg.PoolClient,
  userId: string,
  pauseId: string,
): Promise<Set<string>> {
  const res = await c.query<{ source_event_id: string; agent_id: string }>(SELECT_REPLAYED, [
    userId,
    pauseId,
  ]);
  return new Set(res.rows.map((r) => wakeKey(r.source_event_id, r.agent_id)));
}

/**
 * Record that the replay of these held wakes is finished (idempotent). Throws when it cannot
 * record, so the resume is retried and nothing is taken as done that was not.
 * @param deps - routing dependencies.
 * @param userId - tenant id.
 * @param pauseId - the room.paused event.
 * @param wakes - the finished wakes.
 */
export async function markReplayed(
  deps: RoutingDeps,
  userId: string,
  pauseId: string,
  wakes: readonly HeldWake[],
): Promise<void> {
  if (wakes.length === 0) return;
  const params = [
    ...[userId, pauseId, wakes.map((w) => w.sourceEventId)],
    ...[wakes.map((w) => w.agentId), wakes.map((w) => w.roomId)],
  ];
  await withUserContext(deps.pool, userId, (c) => c.query(INSERT_REPLAYED, params));
}
