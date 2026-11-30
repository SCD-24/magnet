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

/** A listed thread with its title sources, preview and archive flag. */
interface DetailRow extends ThreadRow {
  title: string | null;
  first_text: string | null;
  preview: string | null;
  archived: boolean;
}

/** Longest derived thread title and preview, in characters. */
const TITLE_CHARS = 80;
const PREVIEW_CHARS = 120;

/** The `via` values of an agent.reply that opens a thread on its own, with no message before it. */
const THREAD_OPENING_VIAS = [AGENT_REPLY_VIA_ROUTINE_DELIVERY, AGENT_REPLY_VIA_WORK_ITEM_NOTICE];

/**
 * A 1:1 thread is one the caller opened with `targetAgentId` set on a message.received event
 * (room messages carry no target agent), or one the agent wrote to on its own: a routine of the
 * agent delivered its result there (an agent.reply with via `routine_delivery`) or the runtime
 * left a work-item budget notice there (via `work_item_notice`). A thread that is a room is
 * excluded as well. Rows are (id, occurred_at, thread_id).
 */
const EVENT_ROWS = `SELECT e.id, e.occurred_at, e.payload->>'threadId' AS thread_id
    FROM event_log.event e
    WHERE e.user_id = $1 AND e.payload->>'threadId' IS NOT NULL
      AND ((e.type = 'message.received' AND e.payload->>'targetAgentId' = $2)
        OR (e.type = 'agent.reply' AND e.payload->>'via' = ANY($4::text[]) AND e.payload->>'agentId' = $2))`;

/**
 * A fork of a thread with the agent, which has no event until its first message: its state row
 * (by thread_state_user_agent_idx), at the fork's own ULID and creation time. The fork's ULID is
 * taken when it is created, so it sorts with event ids, and the fork's own events are newer.
 */
const FORK_ROWS = `SELECT s.thread_id::text, s.created_at, s.thread_id::text
    FROM runtime.thread_state s
    WHERE s.user_id = $1 AND s.agent_id = $2 AND s.parent_thread_id IS NOT NULL`;

/**
 * Thread `thread` is a room of user $1 that runtime.purge_room deleted: the purge appends
 * room.deleted in its own transaction (0051, 0281) and the append-only log keeps it, while the
 * room's message, routine-delivery and work-item-notice events stay too. A room's id is the
 * server's, never one a 1:1 thread was opened with, so no 1:1 thread matches. By
 * event_user_room_snake_idx (0231), whose predicate the LIKE repeats.
 */
const PURGED_ROOM = (thread: string): string => `EXISTS (SELECT 1 FROM event_log.event d
    WHERE d.user_id = $1 AND d.type LIKE 'room.%' AND d.type = 'room.deleted'
      AND d.payload->>'room_id' = ${thread})`;

/** The threads of the given rows, with their newest id and time, rooms (even purged) left out. */
function listedSql(rows: string): string {
  return `SELECT t.thread_id, max(t.id) AS last_event_id,
    max(t.occurred_at) AS last_activity_at
  FROM (${rows}) t
  WHERE NOT EXISTS (SELECT 1 FROM runtime.room r WHERE r.id = t.thread_id)
    AND NOT ${PURGED_ROOM('t.thread_id')}`;
}
/** The listed thread is not archived (its state row, if any, has no archived_at). */
const NOT_ARCHIVED = `NOT EXISTS (SELECT 1 FROM runtime.thread_state a
      WHERE a.thread_id = t.thread_id AND a.user_id = $1 AND a.archived_at IS NOT NULL)`;

/** The newest listed thread (event threads and forks) that is not archived. */
const LATEST_SQL = `${listedSql(`${EVENT_ROWS} UNION ALL ${FORK_ROWS}`)}
    AND ${NOT_ARCHIVED}
  GROUP BY 1 ORDER BY max(t.id) DESC LIMIT $3`;

/**
 * A thread's message events (side questions and their answers left out), by
 * event_user_thread_idx (0231): its predicate is implied by the type tests below, and the ORDER BY
 * is the index's own column order.
 */
const MESSAGES_OF = (thread: string): string => `FROM event_log.event e
    WHERE e.user_id = $1 AND e.payload->>'threadId' = ${thread}
      AND e.payload->>'side' IS DISTINCT FROM 'true'`;
const NEWEST = `ORDER BY e.user_id DESC, e.payload->>'threadId' DESC, e.id DESC LIMIT 1`;

/**
 * The listed threads (event threads and forks) without archived ones (unless $5), plus per listed
 * thread: the stored title, the first user message (only when there is no stored title), the
 * newest message and, for a fork with none yet, the newest parent message it keeps (by its
 * cutoff), each a LATERAL index walk of one row, so the page costs one statement.
 */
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

/**
 * The agent of a user's 1:1 thread ($2): the agent its state row names (a fork has no event yet),
 * else the one of its newest opening event. None for a room (even purged) or a thread that is not
 * the user's.
 */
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

/** A derived text, or undefined when it is missing or blank. */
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

/**
 * List a user's 1:1 threads with an agent, most recent activity first, with each thread's title
 * (the stored one, else the first user message cut to 80 characters), preview (the newest
 * message or reply cut to 120, side questions left out) and archive flag. A fork is listed from
 * its creation, before its first message; until then its preview is the newest parent message it
 * keeps. Archived threads are left out unless asked for.
 * @param c - client already inside the user's context transaction.
 * @param userId - tenant ULID.
 * @param agentId - agent ULID.
 * @param limit - maximum number of threads.
 * @param includeArchived - also list archived threads.
 */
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

/**
 * The user's most recently active 1:1 thread with an agent that is not archived, or null when
 * there is none: the thread listAgentThreads lists first. A fork with no message yet counts from
 * its creation, so after /rewind (fork, archive the old thread) routine deliveries and work-item
 * notices go to the fork, never into the archived thread; with every thread archived the caller
 * opens a new one, as the web does.
 * @param c - client already inside the user's context transaction.
 * @param userId - tenant ULID.
 * @param agentId - agent ULID.
 */
export async function latestAgentThread(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
): Promise<string | null> {
  const params = [userId, agentId, 1, THREAD_OPENING_VIAS];
  const res = await c.query<ThreadRow>(LATEST_SQL, params);
  return res.rows[0]?.thread_id ?? null;
}

/**
 * The agent of a user's 1:1 thread, or null for a room, an unknown thread or another user's.
 * @param c - client already inside the user's context transaction.
 * @param userId - tenant ULID.
 * @param threadId - thread ULID.
 */
export async function threadAgent(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
): Promise<string | null> {
  const params = [userId, threadId, THREAD_OPENING_VIAS];
  const res = await c.query<{ agent_id: string }>(THREAD_AGENT_SQL, params);
  return res.rows[0]?.agent_id ?? null;
}

/**
 * Whether the thread is a room of the user's that was permanently deleted (runtime.purge_room).
 * Such a thread id is not found: it is neither a room any more nor a 1:1 thread.
 * @param c - client already inside the user's context transaction.
 * @param userId - tenant ULID.
 * @param threadId - thread ULID.
 */
export async function roomPurged(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
): Promise<boolean> {
  const res = await c.query<{ purged: boolean }>(ROOM_PURGED_SQL, [userId, threadId]);
  return res.rows[0]?.purged === true;
}
