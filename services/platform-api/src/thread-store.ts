import type { PatchThread, ThreadState } from '@magnet/api-contract';
import type pg from 'pg';

const COLUMNS = `thread_id, agent_id, title, archived_at, goal, parent_thread_id, parent_cutoff_at,
  version`;

const SELECT_SQL = `SELECT ${COLUMNS} FROM runtime.thread_state WHERE thread_id = $1 AND user_id = $2`;
const INSERT_SQL = `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id, title, archived_at,
    goal)
  VALUES ($1, $2, $3, $4, CASE WHEN $5::boolean THEN now() END, $6)
  ON CONFLICT (user_id, thread_id) DO NOTHING RETURNING ${COLUMNS}`;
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
const LOCK_THREAD_SQL =
  "SELECT pg_advisory_xact_lock_shared(hashtextextended('thread-state:' || $1::text || ':' || $2::text, 0))";
const LOCK_AGENT_SQL =
  "SELECT pg_advisory_xact_lock_shared(hashtextextended('thread-state-agent:' || $1::text || ':' || $2::text, 0))";
const AGENT_SQL = 'SELECT 1 FROM registry.agent WHERE id = $1 AND owner_id = $2';
const MEMBER_SQL = `SELECT 1 FROM runtime.room_member
  WHERE room_id = $1 AND agent_id = $2 AND user_id = $3`;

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

export async function readState(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
): Promise<ThreadState> {
  const row = (await c.query<StateRow>(SELECT_SQL, [threadId, userId])).rows[0];
  return row === undefined ? defaultState(threadId) : toState(row);
}

export interface PatchTarget {
  threadId: string;
  userId: string;
  agentId: string | null;
}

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

export async function lockThread(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
): Promise<void> {
  await c.query(LOCK_THREAD_SQL, [userId, threadId]);
}

export async function agentStands(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
): Promise<boolean> {
  await c.query(LOCK_AGENT_SQL, [userId, agentId]);
  return (await c.query(AGENT_SQL, [agentId, userId])).rows.length > 0;
}

export async function isRoom(c: pg.PoolClient, userId: string, threadId: string): Promise<boolean> {
  return (await c.query(ROOM_SQL, [threadId, userId])).rows.length > 0;
}

export async function isRoomMember(
  c: pg.PoolClient,
  userId: string,
  roomId: string,
  agentId: string,
): Promise<boolean> {
  return (await c.query(MEMBER_SQL, [roomId, agentId, userId])).rows.length > 0;
}

export async function messageCutoff(
  c: pg.PoolClient,
  ids: { userId: string; threadId: string; agentId: string; messageId: string },
): Promise<Date | null> {
  const params = [ids.userId, ids.messageId, ids.threadId, ids.agentId];
  const row = (await c.query<{ cutoff: Date }>(CUTOFF_SQL, params)).rows[0];
  return row?.cutoff ?? null;
}

export async function threadTitle(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
): Promise<string | null> {
  const row = (await c.query<{ title: string | null }>(TITLE_SQL, [userId, threadId])).rows[0];
  return row?.title ?? null;
}

export interface ForkRow {
  threadId: string;
  userId: string;
  agentId: string;
  title: string;
  parentThreadId: string;
  parentCutoffAt: Date;
}

export async function insertFork(c: pg.PoolClient, f: ForkRow): Promise<void> {
  const params = [f.threadId, f.userId, f.agentId, f.title, f.parentThreadId, f.parentCutoffAt];
  await c.query(FORK_SQL, params);
}

export async function appendCompactRequest(
  c: pg.PoolClient,
  e: { id: string; userId: string; threadId: string; agentId: string | null },
): Promise<void> {
  const payload = { threadId: e.threadId, ...(e.agentId === null ? {} : { agentId: e.agentId }) };
  await c.query('SET LOCAL ROLE platform_api_room_events');
  await c.query(COMPACT_SQL, [e.id, e.agentId, JSON.stringify(payload), e.userId]);
}
