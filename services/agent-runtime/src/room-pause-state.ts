import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type { RoomWakeHeldPayload } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';

/**
 * A user-initiated room pause, as the task insert sees it.
 *
 * A room is paused while it has a room.paused event (platform-api) that no room.pause_resumed of
 * the same correlationId answers. While it is, a wake into the room creates no task: the wake is
 * recorded as room.wake_held on the insert's own transaction, and the resume replays its source
 * event (room-pause-resume.ts). The read runs under the shared per-room pause lock; platform-api
 * takes the exclusive lock with the same key to pause and to resume, so a wake either commits its
 * hold before the resume does (and the replay reads it) or reads the pause as resumed.
 */

/**
 * The shared per-room pause lock, released when the transaction ends. The key must stay equal to
 * the one platform-api locks exclusively: 'room-pause:' || userId || ':' || roomId.
 */
export const LOCK_ROOM_PAUSE_SHARED =
  "SELECT pg_advisory_xact_lock_shared(hashtextextended('room-pause:' || $1::text || ':' || $2::text, 0))";

/** The room's open user pause: the newest room.paused that no room.pause_resumed answers. */
export const SELECT_ACTIVE_PAUSE = `SELECT p.id FROM event_log.event p
  WHERE p.user_id = $1 AND p.type = '${EVENT_TYPES.roomPaused}' AND p.trust = 'user'
    AND p.source = 'platform-api' AND p.payload->>'roomId' = $2::text
    AND NOT EXISTS (SELECT 1 FROM event_log.event r
      WHERE r.user_id = p.user_id AND r.type = '${EVENT_TYPES.roomPauseResumed}'
        AND r.trust = 'user' AND r.source = 'platform-api' AND r.payload->>'correlationId' = p.id)
  ORDER BY p.id DESC LIMIT 1`;

/** Once per (user, pauseId, sourceEventId, agentId): the unique index room_wake_held_once_idx (0279). */
const INSERT_WAKE_HELD = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, NULL, '${EVENT_TYPES.roomWakeHeld}', $2, now(), $3, 'agent-runtime', 'system')
  ON CONFLICT DO NOTHING`;

/** The wake the gate decides: who would be woken, into which room, by which event. */
export interface PausableWake {
  userId: string;
  /** The thread the task would run in; a room's thread id is the room id. */
  roomId: string;
  sourceEventId: string;
  agentId: string;
}

/** What the gate needs from routing. */
export interface PauseGateDeps {
  newId: () => string;
  logger: Logger;
}

/**
 * The room's open user pause, read under the shared room-pause lock (taken first).
 * @param c - a client inside the wake's user-scoped transaction.
 * @param userId - tenant id.
 * @param roomId - the thread the wake runs in.
 * @returns the room.paused event id, or undefined when the room is not paused (or no room).
 */
export async function activePauseOf(
  c: pg.PoolClient,
  userId: string,
  roomId: string,
): Promise<string | undefined> {
  await c.query(LOCK_ROOM_PAUSE_SHARED, [userId, roomId]);
  const res = await c.query<{ id: string }>(SELECT_ACTIVE_PAUSE, [userId, roomId]);
  return res.rows[0]?.id;
}

/** The pause read; a failure is logged at warn and thrown, so the wake's transaction rolls back. */
async function readPause(
  c: pg.PoolClient,
  deps: PauseGateDeps,
  wake: PausableWake,
): Promise<string | undefined> {
  try {
    return await activePauseOf(c, wake.userId, wake.roomId);
  } catch (error) {
    const { roomId, sourceEventId, agentId } = wake;
    const what = { event: 'room.pause_read_failed', roomId, sourceEventId, agentId };
    deps.logger.warn({ ...what, err: String(error) }, 'room pause state unreadable: wake retried');
    throw error;
  }
}

/**
 * Hold a wake while its room is paused: record room.wake_held (once per pause, source event and
 * agent) on the caller's transaction, so it commits or rolls back with the wake. A failed read
 * throws: no hold and no task are written, and the source event is retried like any transient
 * database error of its subscriber.
 * @param c - a client inside the wake's user-scoped transaction.
 * @param deps - id generator and logger.
 * @param wake - the wake.
 * @returns whether the wake is held (the room is paused): the caller creates no task.
 */
export async function holdIfPaused(
  c: pg.PoolClient,
  deps: PauseGateDeps,
  wake: PausableWake,
): Promise<boolean> {
  const pauseId = await readPause(c, deps, wake);
  if (pauseId === undefined) return false;
  const { roomId, sourceEventId, agentId } = wake;
  const held: RoomWakeHeldPayload = { roomId, pauseId, sourceEventId, agentId };
  const res = await c.query(INSERT_WAKE_HELD, [deps.newId(), JSON.stringify(held), wake.userId]);
  if ((res.rowCount ?? 0) > 0) {
    deps.logger.info({ event: 'room.wake_held', ...held }, 'wake held: room paused');
  }
  return true;
}

const SELECT_OWN_TASK =
  'SELECT 1 FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2';

/**
 * The early hold of a new wake, before anything is asked or charged for it (the Policy Guard, a
 * wake budget): while the room is paused the wake is held as at the insert, so no approval card
 * or budget notice is raised for it; the resume's replay runs the original handler, which then
 * asks the Guard and charges the budget. A wake whose task exists is never held. A failed read
 * throws (no hold, no task), so the source event is retried. The check on the task insert still
 * runs: a pause that starts after this check is caught there.
 * @param deps - pool, id generator and logger.
 * @param wake - the wake, without its room.
 * @param roomOf - the room the task would run in, read on the same transaction; null when none.
 * @returns whether the wake is held: the caller asks nothing and creates no task.
 */
export function heldBeforeAsking(
  deps: PauseGateDeps & { pool: pg.Pool },
  wake: Omit<PausableWake, 'roomId'>,
  roomOf: (c: pg.PoolClient) => Promise<string | null> | string | null,
): Promise<boolean> {
  return withUserContext(deps.pool, wake.userId, async (c) => {
    const roomId = await roomOf(c);
    if (roomId === null) return false;
    const own = await c.query(SELECT_OWN_TASK, [wake.sourceEventId, wake.agentId]);
    if (own.rows.length > 0) return false;
    return holdIfPaused(c, deps, { ...wake, roomId });
  });
}
