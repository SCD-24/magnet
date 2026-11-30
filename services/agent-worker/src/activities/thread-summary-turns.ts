/**
 * The turns a thread compaction summarises. The selection mirrors memory-engine's thread-turns.ts
 * (older summary, fork parents up to their cutoff, millisecond comparisons): what it leaves out of
 * the new summary_until must be what that reader still shows. Unlike that reader, which takes the
 * newest turns, this takes the oldest unsummarised ones, so a cap never hides an unsummarised turn.
 */
import type pg from 'pg';

/** Most fork parents followed above the requested thread (memory-engine MAX_FORK_PARENTS). */
export const MAX_FORK_PARENTS = 5;
/** Most turns one compaction summarises; later ones stay as they are. */
export const SUMMARY_MAX_TURNS = 500;
/** Most characters of turn text one compaction sends; later turns stay as they are. */
export const SUMMARY_INPUT_MAX_CHARS = 200_000;
const TRUNCATED_MARK = '\n[truncated]';

export interface SummaryTurn {
  role: string;
  agent_id: string | null;
  content: string;
  created_at: Date;
  taint: string[];
}

/** What a compaction reads: the summaries that still apply, then the turns after them. */
export interface ThreadMaterial {
  /** Older summaries, oldest first; the new summary replaces them, so it must cover them. */
  summaries: string[];
  /** Oldest first. */
  turns: SummaryTurn[];
}

interface ChainRow {
  thread_id: string;
  cutoff: Date | null;
  summary: string | null;
  summary_until: Date | null;
}

interface Window {
  threadId: string;
  after: Date | null;
  until: Date | null;
}

const SELECT_CHAIN = `WITH RECURSIVE chain (depth, thread_id, cutoff, path) AS (
    SELECT 0, $1::text, NULL::timestamptz, ARRAY[$1::text]
    UNION ALL
    SELECT c.depth + 1, s.parent_thread_id::text, LEAST(c.cutoff, s.parent_cutoff_at),
           c.path || s.parent_thread_id::text
    FROM chain c JOIN runtime.thread_state s ON s.thread_id = c.thread_id
    WHERE s.agent_id = $2 AND s.parent_cutoff_at IS NOT NULL AND c.depth < $3
      AND s.parent_thread_id::text <> ALL (c.path)
  )
  SELECT c.thread_id, c.cutoff, s.summary, s.summary_until
  FROM chain c LEFT JOIN runtime.thread_state s ON s.thread_id = c.thread_id
  WHERE c.depth = 0 OR s.thread_id IS NULL OR s.agent_id = $2
  ORDER BY c.depth`;

/** The oldest $5 turns of the windows; the thread's own include every agent's (a room). */
const SELECT_TURNS = `SELECT t.role, t.agent_id, t.content, t.created_at, t.taint
  FROM unnest($1::text[], $2::timestamptz[], $3::timestamptz[]) AS w (thread_id, after_at, until_at)
  JOIN history.interaction_turn t ON t.thread_id = w.thread_id
  WHERE (w.after_at IS NULL OR date_trunc('milliseconds', t.created_at) > w.after_at)
    AND (w.until_at IS NULL OR date_trunc('milliseconds', t.created_at) <= w.until_at)
    AND (t.thread_id = $6 OR t.agent_id = $4)
  ORDER BY t.created_at ASC, (t.role = 'user') DESC, t.id ASC LIMIT $5`;

/** The row's summary when it applies: within the fork cutoff and newer than `floor`. */
function applying(row: ChainRow, floor: Date | null): { text: string; until: Date } | undefined {
  const { summary, summary_until: until, cutoff } = row;
  if (!summary || until === null) return undefined;
  if (cutoff !== null && until > cutoff) return undefined;
  if (floor !== null && until <= floor) return undefined;
  return { text: summary, until };
}

/** The chain's applying summaries (oldest first) and the turn window of each thread. */
function planChain(rows: readonly ChainRow[]): { summaries: string[]; windows: Window[] } {
  const summaries: string[] = [];
  const windows: Window[] = [];
  let floor: Date | null = null;
  for (const row of rows) {
    const summary = applying(row, floor);
    if (summary !== undefined) summaries.unshift(summary.text);
    floor = summary?.until ?? floor;
    windows.push({ threadId: row.thread_id, after: floor, until: row.cutoff });
  }
  return { summaries, windows };
}

/** Runs of turns sharing a millisecond: summary_until cannot separate them. */
function byMillisecond(turns: readonly SummaryTurn[]): SummaryTurn[][] {
  const groups: SummaryTurn[][] = [];
  for (const turn of turns) {
    const last = groups[groups.length - 1];
    if (last?.[0]?.created_at.getTime() === turn.created_at.getTime()) last.push(turn);
    else groups.push([turn]);
  }
  return groups;
}

const sizeOf = (turns: readonly SummaryTurn[]) =>
  turns.reduce((sum, t) => sum + t.content.length, 0);

/** An oldest group over the budget on its own is cut, so compaction can still move past it. */
function cutToBudget(group: SummaryTurn[]): SummaryTurn[] {
  if (sizeOf(group) <= SUMMARY_INPUT_MAX_CHARS) return group;
  const share = Math.floor(SUMMARY_INPUT_MAX_CHARS / group.length);
  return group.map((t) =>
    t.content.length <= share
      ? t
      : { ...t, content: `${t.content.slice(0, share)}${TRUNCATED_MARK}` },
  );
}

/**
 * The longest prefix of whole millisecond groups within the turn and character caps, never less
 * than the oldest group.
 * @param rows - up to SUMMARY_MAX_TURNS + 1 turns, oldest first; the extra one shows there are more.
 * @returns the turns to summarise.
 */
export function oldestWithinCaps(rows: readonly SummaryTurn[]): SummaryTurn[] {
  const groups = byMillisecond(rows);
  // The group the row limit cut into may be incomplete.
  if (rows.length > SUMMARY_MAX_TURNS) groups.pop();
  const [first, ...rest] = groups;
  if (first === undefined) return [];
  const kept = cutToBudget(first);
  let size = sizeOf(kept);
  for (const group of rest) {
    size += sizeOf(group);
    if (size > SUMMARY_INPUT_MAX_CHARS) break;
    kept.push(...group);
  }
  return kept;
}

/**
 * Read what a compaction of the thread summarises, on a client in the user's context.
 * @param c - the client.
 * @param agentId - the agent; fork parents are followed only within its threads.
 * @param threadId - the thread.
 * @returns the older summaries and the oldest unsummarised turns within the caps.
 */
export async function readThreadMaterial(
  c: pg.PoolClient,
  agentId: string,
  threadId: string,
): Promise<ThreadMaterial> {
  const chain = await c.query<ChainRow>(SELECT_CHAIN, [threadId, agentId, MAX_FORK_PARENTS]);
  const { summaries, windows } = planChain(chain.rows);
  const res = await c.query<SummaryTurn>(SELECT_TURNS, [
    windows.map((w) => w.threadId),
    windows.map((w) => w.after),
    windows.map((w) => w.until),
    agentId,
    SUMMARY_MAX_TURNS + 1,
    threadId,
  ]);
  return { summaries, turns: oldestWithinCaps(res.rows) };
}
