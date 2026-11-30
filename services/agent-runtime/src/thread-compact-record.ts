import { roomPurged, withUserContext } from '@magnet/db';
import { EVENT_TYPES, threadCompactedPayloadSchema } from '@magnet/runtime-contracts';
import type { SummariseThreadResult } from '@magnet/runtime-contracts';
import type pg from 'pg';

/** Name the compaction workflow is registered under (see workflows/compact-thread.ts). */
export const COMPACT_WORKFLOW_NAME = 'compactThread';

/** One compaction per thread at a time: a second start while one runs is a duplicate. */
export function compactWorkflowId(threadId: string): string {
  return `compact:${threadId}`;
}

/** Input of the compactThread workflow. */
export interface CompactThreadInput {
  userId: string;
  threadId: string;
  /** The agent whose model writes the summary. */
  agentId: string;
  /** A room thread: its state row names no agent. */
  room: boolean;
}

/** What recordThreadSummary is given: the workflow input and the worker's summary. */
export type RecordThreadSummaryInput = CompactThreadInput &
  SummariseThreadResult & { summaryUntil: string };

/** The compaction activities served on the agent-runtime task queue. */
export interface ThreadCompactActivities {
  /** True while a task of the thread is running. */
  threadHasRunningTask(input: { userId: string; threadId: string }): Promise<boolean>;
  /**
   * Store the summary unless the stored one already reaches as far, and append thread.compacted
   * in the same transaction. False when nothing was written.
   */
  recordThreadSummary(input: RecordThreadSummaryInput): Promise<{ recorded: boolean }>;
}

/** Dependencies of the compaction activities. */
export interface ThreadCompactDeps {
  pool: pg.Pool;
  newId: () => string;
}

/** Whether a task of the thread ($1) is running; the thread id is on its task.created event. */
const SELECT_RUNNING = `SELECT EXISTS (
  SELECT 1 FROM runtime.task t
  JOIN event_log.event te ON te.task_id = t.id AND te.type = '${EVENT_TYPES.taskCreated}'
   AND te.payload->>'threadId' = $1
  WHERE t.status = 'running') AS running`;

/**
 * Write the summary, creating the state row when there is none. An existing row is changed only
 * when the new summary reaches further, so summary_until never moves back and a retried activity
 * writes nothing twice. Bumping version makes a concurrent user PATCH at the old version miss
 * (409, retried by the client) instead of either write being lost; only summary columns change.
 */
const UPSERT_SUMMARY = `INSERT INTO runtime.thread_state AS s
    (thread_id, user_id, agent_id, summary, summary_until)
  VALUES ($1, $2, $3, $4, $5)
  ON CONFLICT (user_id, thread_id) DO UPDATE SET summary = EXCLUDED.summary,
    summary_until = EXCLUDED.summary_until, version = s.version + 1, updated_at = now()
  WHERE s.user_id = EXCLUDED.user_id
    AND (s.summary_until IS NULL OR s.summary_until < EXCLUDED.summary_until)
  RETURNING s.thread_id`;

const INSERT_COMPACTED = `INSERT INTO event_log.event
    (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, NULL, '${EVENT_TYPES.threadCompacted}', $3, now(), $4, 'agent-runtime', 'system')`;

/**
 * The shared per-thread state lock, released when the transaction ends. The key must stay equal
 * to the one runtime.purge_room locks exclusively (0281): 'thread-state:' || userId || ':' || id.
 */
const LOCK_THREAD_STATE_SHARED =
  "SELECT pg_advisory_xact_lock_shared(hashtextextended('thread-state:' || $1::text || ':' || $2::text, 0))";
/**
 * The shared per-agent state lock. The key must stay equal to the one registry.purge_agent locks
 * exclusively (0282): 'thread-state-agent:' || userId || ':' || agentId.
 */
const LOCK_AGENT_STATE_SHARED =
  "SELECT pg_advisory_xact_lock_shared(hashtextextended('thread-state-agent:' || $1::text || ':' || $2::text, 0))";

const SELECT_ROOM = 'SELECT 1 FROM runtime.room WHERE id = $1 AND user_id = $2';
const SELECT_AGENT = 'SELECT 1 FROM registry.agent WHERE id = $1 AND owner_id = $2';

/**
 * Whether a room thread's room still exists, read under the shared thread state lock: a room
 * purged meanwhile gets no state row back (its purge deleted the one it had).
 */
async function roomStands(c: pg.PoolClient, userId: string, threadId: string): Promise<boolean> {
  await c.query(LOCK_THREAD_STATE_SHARED, [userId, threadId]);
  const found = await c.query(SELECT_ROOM, [threadId, userId]);
  return found.rows.length > 0;
}

/**
 * Whether a 1:1 thread's agent still exists, read under the shared agent state lock: an agent
 * purged meanwhile gets no state row back (its purge deleted the ones it had). A thread that is a
 * purged room is no 1:1 thread (a request started before compactTarget refused those).
 */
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
  const payload = threadCompactedPayloadSchema.parse({ threadId, summaryUntil, turnCount });
  const stateAgent = input.room ? null : agentId;
  const params = [threadId, userId, stateAgent, input.summary, summaryUntil];
  const written = await c.query(UPSERT_SUMMARY, params);
  if (written.rows.length === 0) return false;
  await c.query(INSERT_COMPACTED, [newId(), agentId, JSON.stringify(payload), userId]);
  return true;
}

/**
 * Create the compaction activities. Both run in the user's context, so row-level security keeps
 * them to the user's tasks and thread state.
 * @param deps - pool and event id generator.
 * @returns the activity implementations.
 */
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
