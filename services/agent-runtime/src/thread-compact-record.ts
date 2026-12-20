import { roomPurged, withUserContext } from '@magnet/db';
import { EVENT_TYPES, threadCompactedPayloadSchema } from '@magnet/runtime-contracts';
import type { SummariseThreadResult } from '@magnet/runtime-contracts';
import type pg from 'pg';

export const COMPACT_WORKFLOW_NAME = 'compactThread';

export function compactWorkflowId(threadId: string): string {
  return `compact:${threadId}`;
}

export interface CompactThreadInput {
  userId: string;
  threadId: string;
  agentId: string;
  room: boolean;
}

export type RecordThreadSummaryInput = CompactThreadInput &
  SummariseThreadResult & { summaryUntil: string };

export interface ThreadCompactActivities {
  threadHasRunningTask(input: { userId: string; threadId: string }): Promise<boolean>;
  recordThreadSummary(input: RecordThreadSummaryInput): Promise<{ recorded: boolean }>;
}

export interface ThreadCompactDeps {
  pool: pg.Pool;
  newId: () => string;
}

const SELECT_RUNNING = `SELECT EXISTS (
  SELECT 1 FROM runtime.task t
  JOIN event_log.event te ON te.task_id = t.id AND te.type = '${EVENT_TYPES.taskCreated}'
   AND te.payload->>'threadId' = $1
  WHERE t.status = 'running') AS running`;

const UPSERT_SUMMARY = `INSERT INTO runtime.thread_state AS s
    (thread_id, user_id, agent_id, summary, summary_until, summary_taint, summary_taint_until)
  VALUES ($1, $2, $3, $4, $5, $6::text[], $5)
  ON CONFLICT (user_id, thread_id) DO UPDATE SET summary = EXCLUDED.summary,
    summary_until = EXCLUDED.summary_until, summary_taint = EXCLUDED.summary_taint,
    summary_taint_until = EXCLUDED.summary_until, version = s.version + 1, updated_at = now()
  WHERE s.user_id = EXCLUDED.user_id
    AND (s.summary_until IS NULL OR s.summary_until < EXCLUDED.summary_until)
  RETURNING s.thread_id`;

const INSERT_COMPACTED = `INSERT INTO event_log.event
    (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, NULL, '${EVENT_TYPES.threadCompacted}', $3, now(), $4, 'agent-runtime', 'system')`;

const LOCK_THREAD_STATE_SHARED =
  "SELECT pg_advisory_xact_lock_shared(hashtextextended('thread-state:' || $1::text || ':' || $2::text, 0))";
const LOCK_AGENT_STATE_SHARED =
  "SELECT pg_advisory_xact_lock_shared(hashtextextended('thread-state-agent:' || $1::text || ':' || $2::text, 0))";

const SELECT_ROOM = 'SELECT 1 FROM runtime.room WHERE id = $1 AND user_id = $2';
const SELECT_AGENT = 'SELECT 1 FROM registry.agent WHERE id = $1 AND owner_id = $2';

async function roomStands(c: pg.PoolClient, userId: string, threadId: string): Promise<boolean> {
  await c.query(LOCK_THREAD_STATE_SHARED, [userId, threadId]);
  const found = await c.query(SELECT_ROOM, [threadId, userId]);
  return found.rows.length > 0;
}

async function agentStands(
  c: pg.PoolClient,
  ids: { userId: string; threadId: string; agentId: string },
): Promise<boolean> {
  if (await roomPurged(c, ids.userId, ids.threadId)) return false;
  await c.query(LOCK_AGENT_STATE_SHARED, [ids.userId, ids.agentId]);
  const found = await c.query(SELECT_AGENT, [ids.agentId, ids.userId]);
  return found.rows.length > 0;
}

async function recordSummary(
  c: pg.PoolClient,
  newId: () => string,
  input: RecordThreadSummaryInput,
): Promise<boolean> {
  const { userId, threadId, agentId, summaryUntil, turnCount } = input;
  const stands = input.room
    ? await roomStands(c, userId, threadId)
    : await agentStands(c, { userId, threadId, agentId });
  if (!stands) return false;
  const tainted = input.taint === undefined || input.taint.length > 0;
  const payload = threadCompactedPayloadSchema.parse({
    threadId,
    summaryUntil,
    turnCount,
    tainted,
  });
  const stateAgent = input.room ? null : agentId;
  const params = [threadId, userId, stateAgent, input.summary, summaryUntil, input.taint ?? null];
  const written = await c.query(UPSERT_SUMMARY, params);
  if (written.rows.length === 0) return false;
  await c.query(INSERT_COMPACTED, [newId(), agentId, JSON.stringify(payload), userId]);
  return true;
}

export function threadCompactActivities(deps: ThreadCompactDeps): ThreadCompactActivities {
  return {
    async threadHasRunningTask({ userId, threadId }) {
      const res = await withUserContext(deps.pool, userId, (c) =>
        c.query<{ running: boolean }>(SELECT_RUNNING, [threadId]),
      );
      return res.rows[0]?.running === true;
    },
    async recordThreadSummary(input) {
      if (input.summary.trim() === '') return { recorded: false };
      const recorded = await withUserContext(deps.pool, input.userId, (c) =>
        recordSummary(c, deps.newId, input),
      );
      return { recorded };
    },
  };
}
