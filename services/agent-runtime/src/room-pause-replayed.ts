import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import type { RoutingDeps } from './routing.js';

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

export function wakeKey(sourceEventId: string, agentId: string): string {
  return `${sourceEventId}:${agentId}`;
}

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
