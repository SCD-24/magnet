/**
 * SQL of the thread routes (thread-routes.ts). Every function runs on a client already inside the
 * caller's user context, so row-level security limits it to the caller's rows; the statements also
 * name the user, so a role that bypasses row-level security still reads one tenant.
 */
import type { PatchThread, ThreadState } from '@magnet/api-contract';
import type pg from 'pg';

const COLUMNS = `thread_id, agent_id, title, archived_at, goal, parent_thread_id, parent_cutoff_at,
  version`;

const SELECT_SQL = `SELECT ${COLUMNS} FROM runtime.thread_state WHERE thread_id = $1 AND user_id = $2`;
/** First write of a thread's state; nothing when a row exists already (a stale version 0). */
const INSERT_SQL = `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id, title, archived_at,
    goal)
  VALUES ($1, $2, $3, $4, CASE WHEN $5::boolean THEN now() END, $6)
  ON CONFLICT (user_id, thread_id) DO NOTHING RETURNING ${COLUMNS}`;
/** Change the named fields of the row at version $3; nothing when the version moved on. */
const UPDATE_SQL = `UPDATE runtime.thread_state SET
    title = CASE WHEN $4::boolean THEN $5 ELSE title END,
    archived_at = CASE WHEN $6::boolean IS NULL THEN archived_at
      WHEN $6::boolean THEN COALESCE(archived_at, now()) END,
    goal = CASE WHEN $7::boolean THEN $8 ELSE goal END,
    version = version + 1, updated_at = now()
  WHERE thread_id = $1 AND user_id = $2 AND version = $3 RETURNING ${COLUMNS}`;
const FORK_SQL = `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id, title,
    parent_thread_id, parent_cutoff_at)
  VALUES ($1, $2, $3, $4, $5, $6)`;
const ROOM_SQL = 'SELECT 1 FROM runtime.room WHERE id = $1 AND user_id = $2';
/**
 * The shared per-thread and per-agent state locks, released when the transaction ends. The keys
 * must stay equal to the ones runtime.purge_room (0281) and registry.purge_agent (0282) lock
 * exclusively: 'thread-state:' || user || ':' || thread and 'thread-state-agent:' || user || ':'
 * || agent.
 */
const LOCK_THREAD_SQL =
  "SELECT pg_advisory_xact_lock_shared(hashtextextended('thread-state:' || $1::text || ':' || $2::text, 0))";
const LOCK_AGENT_SQL =
  "SELECT pg_advisory_xact_lock_shared(hashtextextended('thread-state-agent:' || $1::text || ':' || $2::text, 0))";
const AGENT_SQL = 'SELECT 1 FROM registry.agent WHERE id = $1 AND owner_id = $2';
const MEMBER_SQL = `SELECT 1 FROM runtime.room_member
  WHERE room_id = $1 AND agent_id = $2 AND user_id = $3`;

/**
 * The fork cutoff of message $2 in thread $3 (agent $4), to the millisecond. The worker writes a
 * step's user and agent history turns in the transaction of its agent.reply (or of a silent
 * step.model_call), so their created_at is that event's occurred_at: a reply's cutoff is its own
 * time, and a user message's is the time of the event that recorded its task's turns (which takes
 * in that task's reply too: both turns share one created_at). A message with no recorded turn yet
 * cuts at its own time. memory-engine keeps parent turns whose created_at, cut to the
 * millisecond, is at most the cutoff. Only a reply in the thread itself counts: a message the
 * task posted to a room on its way (an agent.reply via `room_post`, in the room's thread) comes
 * before the task's turns are written.
 */
const CUTOFF_SQL = `SELECT date_trunc('milliseconds', COALESCE((
      SELECT r.occurred_at FROM runtime.task t
      JOIN event_log.event r ON r.task_id = t.id AND r.user_id = $1
        AND ((r.type = 'agent.reply' AND r.payload->>'threadId' = $3)
          OR (r.type = 'step.model_call' AND r.payload->>'silent' = 'true'))
      WHERE m.type = 'message.received' AND t.source_event_id = m.id AND t.owner_agent_id = $4
        AND t.user_id = $1
      ORDER BY r.id LIMIT 1), m.occurred_at)) AS cutoff
  FROM event_log.event m
  WHERE m.user_id = $1 AND m.id = $2 AND m.payload->>'threadId' = $3
    AND m.type IN ('message.received', 'agent.reply')`;
/** A thread's stored title, else its first user message cut to 80 characters. */
const TITLE_SQL = `SELECT COALESCE(
    (SELECT s.title FROM runtime.thread_state s WHERE s.thread_id = $2 AND s.user_id = $1),
    (SELECT left(e.payload->>'text', 80) FROM event_log.event e
      WHERE e.user_id = $1 AND e.payload->>'threadId' = $2 AND e.type = 'message.received'
      ORDER BY e.user_id, e.payload->>'threadId', e.id LIMIT 1)) AS title`;
const COMPACT_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, NULL, 'thread.compact_requested', $3, now(), $4, 'platform-api', 'user')`;

interface StateRow {
  thread_id: string;
  agent_id: string | null;
  title: string | null;
  archived_at: Date | null;
  goal: string | null;
  parent_thread_id: string | null;
  parent_cutoff_at: Date | null;
  version: number;
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

function toState(r: StateRow): ThreadState {
  return {
    ...r,
    archived_at: iso(r.archived_at),
    parent_cutoff_at: iso(r.parent_cutoff_at),
  };
}

/**
 * The state of a thread with no stored row (version 0).
 * @param threadId - thread ULID.
 */
export function defaultState(threadId: string): ThreadState {
  return {
    thread_id: threadId,
    agent_id: null,
    title: null,
    archived_at: null,
    goal: null,
    parent_thread_id: null,
    parent_cutoff_at: null,
    version: 0,
  };
}

/** The thread's stored state, or the defaults when it has none. */
export async function readState(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
): Promise<ThreadState> {
  const row = (await c.query<StateRow>(SELECT_SQL, [threadId, userId])).rows[0];
  return row === undefined ? defaultState(threadId) : toState(row);
}

/** Where a patch applies: the thread, its owner and the agent of a 1:1 thread (null for a room). */
export interface PatchTarget {
  threadId: string;
  userId: string;
  agentId: string | null;
}

/** Write the patch at `expected_version`; null when that version is stale. */
export async function writeState(
  c: pg.PoolClient,
  t: PatchTarget,
  p: PatchThread,
): Promise<ThreadState | null> {
  const res =
    p.expected_version === 0
      ? await c.query<StateRow>(INSERT_SQL, [
          ...[t.threadId, t.userId, t.agentId, p.title ?? null],
          ...[p.archived === true, p.goal ?? null],
        ])
      : await c.query<StateRow>(UPDATE_SQL, [
          ...[t.threadId, t.userId, p.expected_version, p.title !== undefined, p.title ?? null],
          ...[p.archived ?? null, p.goal !== undefined, p.goal ?? null],
        ]);
  const row = res.rows[0];
  return row === undefined ? null : toState(row);
}

/**
 * Take the shared state lock of a thread, so a room purge (which deletes the room's state row)
 * waits for this transaction, or this transaction reads the room as gone. Call it before
 * {@link isRoom} in a transaction that writes the thread's state row.
 */
export async function lockThread(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
): Promise<void> {
  await c.query(LOCK_THREAD_SQL, [userId, threadId]);
}

/**
 * Whether the user's agent still exists, read under its shared state lock: an agent purged
 * meanwhile gets no 1:1 thread state row back (its purge deleted the ones it had).
 */
export async function agentStands(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
): Promise<boolean> {
  await c.query(LOCK_AGENT_SQL, [userId, agentId]);
  return (await c.query(AGENT_SQL, [agentId, userId])).rows.length > 0;
}

/** Whether a thread id is one of the user's rooms. */
export async function isRoom(c: pg.PoolClient, userId: string, threadId: string): Promise<boolean> {
  return (await c.query(ROOM_SQL, [threadId, userId])).rows.length > 0;
}

/** Whether an agent is a member of the user's room. */
export async function isRoomMember(
  c: pg.PoolClient,
  userId: string,
  roomId: string,
  agentId: string,
): Promise<boolean> {
  return (await c.query(MEMBER_SQL, [roomId, agentId, userId])).rows.length > 0;
}

/** The fork cutoff of a message or reply of the thread, or null when it is not one of them. */
export async function messageCutoff(
  c: pg.PoolClient,
  ids: { userId: string; threadId: string; agentId: string; messageId: string },
): Promise<Date | null> {
  const params = [ids.userId, ids.messageId, ids.threadId, ids.agentId];
  const row = (await c.query<{ cutoff: Date }>(CUTOFF_SQL, params)).rows[0];
  return row?.cutoff ?? null;
}

/** The thread's stored title, else its first user message's text (cut), else null. */
export async function threadTitle(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
): Promise<string | null> {
  const row = (await c.query<{ title: string | null }>(TITLE_SQL, [userId, threadId])).rows[0];
  return row?.title ?? null;
}

/** A new fork's state row. */
export interface ForkRow {
  threadId: string;
  userId: string;
  agentId: string;
  title: string;
  parentThreadId: string;
  parentCutoffAt: Date;
}

/** Store a new fork's state row. */
export async function insertFork(c: pg.PoolClient, f: ForkRow): Promise<void> {
  const params = [f.threadId, f.userId, f.agentId, f.title, f.parentThreadId, f.parentCutoffAt];
  await c.query(FORK_SQL, params);
}

/**
 * Append thread.compact_requested as the event-insert role (the grant lives on
 * `platform_api_room_events`, which nothing inherits). `SET LOCAL` ends with the transaction, so
 * this must be the last statement.
 */
export async function appendCompactRequest(
  c: pg.PoolClient,
  e: { id: string; userId: string; threadId: string; agentId: string | null },
): Promise<void> {
  const payload = { threadId: e.threadId, ...(e.agentId === null ? {} : { agentId: e.agentId }) };
  await c.query('SET LOCAL ROLE platform_api_room_events');
  await c.query(COMPACT_SQL, [e.id, e.agentId, JSON.stringify(payload), e.userId]);
}
