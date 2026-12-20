import { roomPurged } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type pg from 'pg';

export interface CompactTarget {
  agentId: string;
  room: boolean;
}

const ROOM_SQL = 'SELECT 1 FROM runtime.room WHERE id = $1 AND user_id = $2';

const ROOM_AGENT_SQL = `SELECT m.agent_id::text AS agent_id FROM runtime.room r
  JOIN runtime.room_member m ON m.room_id = r.id AND m.user_id = r.user_id
  JOIN registry.agent a ON a.id = m.agent_id AND a.owner_id = $2
  WHERE r.id = $1 AND r.user_id = $2 AND ($3::text IS NULL OR m.agent_id::text = $3::text)
  ORDER BY (m.agent_id = r.lead_agent_id) IS TRUE DESC, m.joined_at, m.agent_id LIMIT 1`;

const THREAD_AGENT_SQL = `SELECT a.id::text AS agent_id FROM (
    (SELECT s.agent_id::text AS agent_id, 0 AS rank FROM runtime.thread_state s
      WHERE s.thread_id = $1 AND s.user_id = $2 AND s.agent_id IS NOT NULL)
    UNION ALL
    (SELECT e.payload->>'ownerAgentId', 1 FROM event_log.event e
      WHERE e.user_id = $2 AND e.type = '${EVENT_TYPES.taskCreated}'
        AND e.payload->>'threadId' = $1
      ORDER BY e.id DESC LIMIT 1)
  ) t JOIN registry.agent a ON a.id::text = t.agent_id AND a.owner_id = $2
  ORDER BY t.rank LIMIT 1`;

async function roomTarget(
  c: pg.PoolClient,
  ids: { userId: string; threadId: string; agentId: string | undefined },
): Promise<CompactTarget | null> {
  const params = [ids.threadId, ids.userId, ids.agentId ?? null];
  const row = (await c.query<{ agent_id: string }>(ROOM_AGENT_SQL, params)).rows[0];
  return row === undefined ? null : { agentId: row.agent_id, room: true };
}

async function directTarget(
  c: pg.PoolClient,
  ids: { userId: string; threadId: string; agentId: string | undefined },
): Promise<CompactTarget | null> {
  if (await roomPurged(c, ids.userId, ids.threadId)) return null;
  const params = [ids.threadId, ids.userId];
  const own = (await c.query<{ agent_id: string }>(THREAD_AGENT_SQL, params)).rows[0]?.agent_id;
  if (own === undefined || (ids.agentId !== undefined && ids.agentId !== own)) return null;
  return { agentId: own, room: false };
}

export async function compactTarget(
  c: pg.PoolClient,
  ids: { userId: string; threadId: string; agentId: string | undefined },
): Promise<CompactTarget | null> {
  const room = await c.query(ROOM_SQL, [ids.threadId, ids.userId]);
  return room.rows.length > 0 ? roomTarget(c, ids) : directTarget(c, ids);
}
