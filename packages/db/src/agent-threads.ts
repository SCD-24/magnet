import type { AgentThread } from '@magnet/api-contract';
import {
  AGENT_REPLY_VIA_ROUTINE_DELIVERY,
  AGENT_REPLY_VIA_WORK_ITEM_NOTICE,
} from '@magnet/runtime-contracts';
import type pg from 'pg';

interface ThreadRow {
  thread_id: string;
  last_event_id: string;
  last_activity_at: Date;
}

interface DetailRow extends ThreadRow {
  title: string | null;
  first_text: string | null;
  preview: string | null;
  archived: boolean;
}

const TITLE_CHARS = 80;
const PREVIEW_CHARS = 120;

const THREAD_OPENING_VIAS = [AGENT_REPLY_VIA_ROUTINE_DELIVERY, AGENT_REPLY_VIA_WORK_ITEM_NOTICE];

const EVENT_ROWS = `SELECT e.id, e.occurred_at, e.payload->>'threadId' AS thread_id
    FROM event_log.event e
    WHERE e.user_id = $1 AND e.payload->>'threadId' IS NOT NULL
      AND ((e.type = 'message.received' AND e.payload->>'targetAgentId' = $2)
        OR (e.type = 'agent.reply' AND e.payload->>'via' = ANY($4::text[]) AND e.payload->>'agentId' = $2))`;

const FORK_ROWS = `SELECT s.thread_id::text, s.created_at, s.thread_id::text
    FROM runtime.thread_state s
    WHERE s.user_id = $1 AND s.agent_id = $2 AND s.parent_thread_id IS NOT NULL`;

const PURGED_ROOM = (thread: string): string => `EXISTS (SELECT 1 FROM event_log.event d
    WHERE d.user_id = $1 AND d.type LIKE 'room.%' AND d.type = 'room.deleted'
      AND d.payload->>'room_id' = ${thread})`;

function listedSql(rows: string): string {
  return `SELECT t.thread_id, max(t.id) AS last_event_id,
    max(t.occurred_at) AS last_activity_at
  FROM (${rows}) t
  WHERE NOT EXISTS (SELECT 1 FROM runtime.room r WHERE r.id = t.thread_id)
    AND NOT ${PURGED_ROOM('t.thread_id')}`;
}
const NOT_ARCHIVED = `NOT EXISTS (SELECT 1 FROM runtime.thread_state a
      WHERE a.thread_id = t.thread_id AND a.user_id = $1 AND a.archived_at IS NOT NULL)`;

const LATEST_SQL = `${listedSql(`${EVENT_ROWS} UNION ALL ${FORK_ROWS}`)}
    AND ${NOT_ARCHIVED}
  GROUP BY 1 ORDER BY max(t.id) DESC LIMIT $3`;

const MESSAGES_OF = (thread: string): string => `FROM event_log.event e
    WHERE e.user_id = $1 AND e.payload->>'threadId' = ${thread}
      AND e.payload->>'side' IS DISTINCT FROM 'true'`;
const NEWEST = `ORDER BY e.user_id DESC, e.payload->>'threadId' DESC, e.id DESC LIMIT 1`;

const DETAIL_SQL = `WITH listed AS (${listedSql(`${EVENT_ROWS} UNION ALL ${FORK_ROWS}`)}
    AND ($5::boolean OR ${NOT_ARCHIVED})
  GROUP BY 1 ORDER BY max(t.id) DESC LIMIT $3)
  SELECT l.thread_id, l.last_event_id, l.last_activity_at, s.title,
    s.archived_at IS NOT NULL AS archived, f.text AS first_text,
    COALESCE(p.text, k.text) AS preview
  FROM listed l
  LEFT JOIN runtime.thread_state s ON s.thread_id = l.thread_id AND s.user_id = $1
  LEFT JOIN LATERAL (SELECT left(e.payload->>'text', ${String(TITLE_CHARS)}) AS text
    ${MESSAGES_OF('l.thread_id')} AND e.type = 'message.received'
    ORDER BY e.user_id, e.payload->>'threadId', e.id LIMIT 1) f ON s.title IS NULL
  LEFT JOIN LATERAL (SELECT left(e.payload->>'text', ${String(PREVIEW_CHARS)}) AS text
    ${MESSAGES_OF('l.thread_id')} AND e.type IN ('message.received', 'agent.reply')
    ${NEWEST}) p ON true
  LEFT JOIN LATERAL (SELECT left(e.payload->>'text', ${String(PREVIEW_CHARS)}) AS text
    ${MESSAGES_OF('s.parent_thread_id')} AND e.type IN ('message.received', 'agent.reply')
      AND p.text IS NULL AND date_trunc('milliseconds', e.occurred_at) <= s.parent_cutoff_at
    ${NEWEST}) k ON true
  ORDER BY l.last_event_id DESC`;

const THREAD_AGENT_SQL = `SELECT a.agent_id FROM (
    (SELECT s.agent_id::text, 0 AS rank FROM runtime.thread_state s
      WHERE s.thread_id = $2 AND s.user_id = $1 AND s.agent_id IS NOT NULL)
    UNION ALL
    (SELECT CASE e.type WHEN 'message.received' THEN e.payload->>'targetAgentId'
        ELSE e.payload->>'agentId' END, 1
      FROM event_log.event e
      WHERE e.user_id = $1 AND e.payload->>'threadId' = $2
        AND ((e.type = 'message.received' AND e.payload->>'targetAgentId' IS NOT NULL)
          OR (e.type = 'agent.reply' AND e.payload->>'via' = ANY($3::text[])))
      ORDER BY e.user_id DESC, e.payload->>'threadId' DESC, e.id DESC LIMIT 1)
  ) a
  WHERE NOT EXISTS (SELECT 1 FROM runtime.room r WHERE r.id = $2 AND r.user_id = $1)
    AND NOT ${PURGED_ROOM('$2')}
  ORDER BY a.rank LIMIT 1`;

const ROOM_PURGED_SQL = `SELECT ${PURGED_ROOM('$2')} AS purged`;

function text(value: string | null): string | undefined {
  return value === null || value.trim() === '' ? undefined : value;
}

function toThread(r: DetailRow): AgentThread {
  const title = text(r.title) ?? text(r.first_text);
  const preview = text(r.preview);
  return {
    thread_id: r.thread_id,
    last_event_id: r.last_event_id,
    last_activity_at: r.last_activity_at.toISOString(),
    ...(title === undefined ? {} : { title }),
    ...(preview === undefined ? {} : { preview }),
    archived: r.archived,
  };
}

export async function listAgentThreads(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
  limit: number,
  includeArchived = false,
): Promise<AgentThread[]> {
  const params = [userId, agentId, limit, THREAD_OPENING_VIAS, includeArchived];
  const res = await c.query<DetailRow>(DETAIL_SQL, params);
  return res.rows.map(toThread);
}

export async function latestAgentThread(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
): Promise<string | null> {
  const params = [userId, agentId, 1, THREAD_OPENING_VIAS];
  const res = await c.query<ThreadRow>(LATEST_SQL, params);
  return res.rows[0]?.thread_id ?? null;
}

export async function threadAgent(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
): Promise<string | null> {
  const params = [userId, threadId, THREAD_OPENING_VIAS];
  const res = await c.query<{ agent_id: string }>(THREAD_AGENT_SQL, params);
  return res.rows[0]?.agent_id ?? null;
}

export async function roomPurged(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
): Promise<boolean> {
  const res = await c.query<{ purged: boolean }>(ROOM_PURGED_SQL, [userId, threadId]);
  return res.rows[0]?.purged === true;
}
