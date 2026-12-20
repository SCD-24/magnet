import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { userTextOfMessage } from './attachment-chain.js';
import type { TranscriptTurn } from './room-transcript.js';

export const EARLIER_TASKS_READ = 20;
export const STOP_NOTE_MAX_LABELS = 10;
export const STOP_NOTE_ROLE = 'system';

const DO_NOT_RESUME = 'Do not continue or redo the stopped work unless the user asks for it again.';

const CANCELLED = 'cancelled';
const FAILED = 'failed';
const USER_REASON = 'user';
const OK_STATUS = 'ok';

export const MAX_FORK_PARENTS = 5;

const WINDOWS = `WITH RECURSIVE chain (depth, thread_id, cutoff, path) AS (
    SELECT 0, $2::text, NULL::timestamptz, ARRAY[$2::text]
    UNION ALL
    SELECT c.depth + 1, s.parent_thread_id::text, LEAST(c.cutoff, s.parent_cutoff_at),
           c.path || s.parent_thread_id::text
    FROM chain c JOIN runtime.thread_state s ON s.thread_id = c.thread_id
    WHERE s.agent_id = $1 AND s.parent_cutoff_at IS NOT NULL
      AND c.depth < ${String(MAX_FORK_PARENTS)} AND s.parent_thread_id::text <> ALL (c.path)
  ), windows AS (
    SELECT c.thread_id, c.cutoff, MAX(CASE WHEN s.summary <> ''
        AND (c.cutoff IS NULL OR s.summary_until <= c.cutoff) THEN s.summary_until END)
      OVER (ORDER BY c.depth ROWS UNBOUNDED PRECEDING) AS after_at
    FROM chain c LEFT JOIN runtime.thread_state s ON s.thread_id = c.thread_id
    WHERE c.depth = 0 OR s.thread_id IS NULL OR s.agent_id = $1
  )`;

const SELECT_EARLIER = `${WINDOWS}
  SELECT t.id, t.status, m.payload->>'text' AS text, m.occurred_at,
    COALESCE(date_trunc('milliseconds', m.occurred_at) <= w.after_at, false) AS summarised,
    EXISTS (SELECT 1 FROM event_log.event r WHERE r.task_id = t.id
      AND (r.type = '${EVENT_TYPES.agentReply}'
        OR (r.type = '${EVENT_TYPES.stepModelCall}' AND r.payload->>'silent' = 'true'))) AS recorded,
    EXISTS (SELECT 1 FROM event_log.event c WHERE c.task_id = t.id
      AND c.type = '${EVENT_TYPES.taskCancelled}' AND c.payload->>'reason' = '${USER_REASON}') AS by_user
  FROM runtime.task t
  JOIN event_log.event te ON te.task_id = t.id AND te.type = '${EVENT_TYPES.taskCreated}'
   AND te.payload->>'side' IS DISTINCT FROM 'true'
  JOIN windows w ON w.thread_id = te.payload->>'threadId'
  LEFT JOIN event_log.event m ON m.id = t.source_event_id
   AND m.type = '${EVENT_TYPES.messageReceived}' AND m.trust = 'user'
  WHERE t.owner_agent_id::text = $1 AND t.id::text < $3
    AND t.requested_by = 'user' AND t.routine_id IS NULL AND t.parent_task_id IS NULL
    AND (w.cutoff IS NULL
      OR date_trunc('milliseconds', COALESCE(m.occurred_at, te.occurred_at)) <= w.cutoff)
  ORDER BY t.id DESC LIMIT ${String(EARLIER_TASKS_READ)}`;

const SELECT_DONE_TOOLS = `SELECT payload->>'toolRef' AS tool_ref FROM event_log.event
  WHERE task_id::text = ANY($1::text[]) AND type = '${EVENT_TYPES.toolOutcome}'
    AND payload->>'status' = '${OK_STATUS}'
  ORDER BY id`;

interface EarlierTask {
  id: string;
  status: string;
  text: string | null;
  occurred_at: Date | null;
  summarised: boolean;
  by_user: boolean;
  recorded: boolean;
}

export interface CancelledContext {
  messages: TranscriptTurn[];
  beforeSummary?: TranscriptTurn[];
  note?: TranscriptTurn;
}

interface Unrecorded {
  turn: TranscriptTurn;
  summarised: boolean;
}

export function stopNote(toolRefs: readonly string[]): string {
  if (toolRefs.length === 0) {
    return `The user stopped your previous work here; no actions had completed. ${DO_NOT_RESUME}`;
  }
  const labels = [...new Set(toolRefs)].slice(0, STOP_NOTE_MAX_LABELS).join(', ');
  const count = toolRefs.length === 1 ? '1 action' : `${String(toolRefs.length)} actions`;
  return `The user stopped your previous work here; ${count} had completed: ${labels}. ${DO_NOT_RESUME}`;
}

function lastCancelledRun(rows: readonly EarlierTask[]): EarlierTask[] {
  const end = rows.findIndex((r) => r.status !== CANCELLED);
  return end === -1 ? [...rows] : rows.slice(0, end);
}

function messageTurn(row: EarlierTask): Unrecorded | undefined {
  const unrecorded = row.status === CANCELLED || row.status === FAILED;
  if (!unrecorded || row.recorded || row.text === null || row.occurred_at === null) {
    return undefined;
  }
  const text = userTextOfMessage(row.text);
  return {
    turn: { role: 'user', text, createdAt: row.occurred_at.toISOString() },
    summarised: row.summarised === true,
  };
}

function newestPerText(found: readonly Unrecorded[]): Unrecorded[] {
  const seen = new Set<string>();
  return found.filter(({ turn }) => !seen.has(turn.text) && seen.add(turn.text));
}

function splitBySummary(found: readonly Unrecorded[]): Omit<CancelledContext, 'note'> {
  const turns = (summarised: boolean) =>
    found.filter((f) => f.summarised === summarised).map((f) => f.turn);
  const beforeSummary = turns(true);
  return { messages: turns(false), ...(beforeSummary.length > 0 ? { beforeSummary } : {}) };
}

async function noteFor(c: pg.PoolClient, run: EarlierTask[]): Promise<TranscriptTurn | undefined> {
  const newest = run[0];
  if (newest === undefined || !run.some((r) => r.by_user)) return undefined;
  const ids = run.map((r) => r.id);
  const done = await c.query<{ tool_ref: string }>(SELECT_DONE_TOOLS, [ids]);
  const createdAt = (newest.occurred_at ?? new Date(0)).toISOString();
  return { role: STOP_NOTE_ROLE, text: stopNote(done.rows.map((r) => r.tool_ref)), createdAt };
}

export async function readCancelledContext(
  pool: pg.Pool,
  req: { userId: string; agentId: string; threadId: string; taskId: string },
): Promise<CancelledContext> {
  return withUserContext(pool, req.userId, async (c) => {
    const res = await c.query<EarlierTask>(SELECT_EARLIER, [req.agentId, req.threadId, req.taskId]);
    const found = newestPerText(res.rows.flatMap((r) => messageTurn(r) ?? [])).reverse();
    const note = await noteFor(c, lastCancelledRun(res.rows));
    return { ...splitBySummary(found), ...(note === undefined ? {} : { note }) };
  });
}

export function withCancelled(
  turns: readonly TranscriptTurn[],
  extra: CancelledContext,
): TranscriptTurn[] {
  const oldest = turns[0] === undefined ? undefined : Date.parse(turns[0].createdAt);
  const inWindow = extra.messages.filter(
    (m) => oldest === undefined || Date.parse(m.createdAt) >= oldest,
  );
  const merged = [...turns, ...(extra.beforeSummary ?? []), ...inWindow].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );
  return extra.note === undefined ? merged : [...merged, extra.note];
}
