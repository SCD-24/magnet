import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type { RoomWakeHeldPayload } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';

export const LOCK_ROOM_PAUSE_SHARED =
  "SELECT pg_advisory_xact_lock_shared(hashtextextended('room-pause:' || $1::text || ':' || $2::text, 0))";

export const SELECT_ACTIVE_PAUSE = `SELECT p.id FROM event_log.event p
  WHERE p.user_id = $1 AND p.type = '${EVENT_TYPES.roomPaused}' AND p.trust = 'user'
    AND p.source = 'platform-api' AND p.payload->>'roomId' = $2::text
    AND NOT EXISTS (SELECT 1 FROM event_log.event r
      WHERE r.user_id = p.user_id AND r.type = '${EVENT_TYPES.roomPauseResumed}'
        AND r.trust = 'user' AND r.source = 'platform-api' AND r.payload->>'correlationId' = p.id)
  ORDER BY p.id DESC LIMIT 1`;

const INSERT_WAKE_HELD = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, NULL, '${EVENT_TYPES.roomWakeHeld}', $2, now(), $3, 'agent-runtime', 'system')
  ON CONFLICT DO NOTHING`;

export interface PausableWake {
  userId: string;
  roomId: string;
  sourceEventId: string;
  agentId: string;
}

export interface PauseGateDeps {
  newId: () => string;
  logger: Logger;
}

export async function activePauseOf(
  c: pg.PoolClient,
  userId: string,
  roomId: string,
): Promise<string | undefined> {
  await c.query(LOCK_ROOM_PAUSE_SHARED, [userId, roomId]);
  const res = await c.query<{ id: string }>(SELECT_ACTIVE_PAUSE, [userId, roomId]);
  return res.rows[0]?.id;
}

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
