import type pg from 'pg';

export const MAX_FORK_PARENTS = 5;
export const SUMMARY_MAX_TURNS = 500;
export const SUMMARY_INPUT_MAX_CHARS = 200_000;
const TRUNCATED_MARK = '\n[truncated]';

export interface SummaryTurn {
  role: string;
  agent_id: string | null;
  content: string;
  created_at: Date;
  taint: string[];
}

export interface ThreadMaterial {
  summaries: string[];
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

const SELECT_TURNS = `SELECT t.role, t.agent_id, t.content, t.created_at, t.taint
  FROM unnest($1::text[], $2::timestamptz[], $3::timestamptz[]) AS w (thread_id, after_at, until_at)
  JOIN history.interaction_turn t ON t.thread_id = w.thread_id
  WHERE (w.after_at IS NULL OR date_trunc('milliseconds', t.created_at) > w.after_at)
    AND (w.until_at IS NULL OR date_trunc('milliseconds', t.created_at) <= w.until_at)
    AND (t.thread_id = $6 OR t.agent_id = $4)
  ORDER BY t.created_at ASC, (t.role = 'user') DESC, t.id ASC LIMIT $5`;

function applying(row: ChainRow, floor: Date | null): { text: string; until: Date } | undefined {
  const { summary, summary_until: until, cutoff } = row;
  if (!summary || until === null) return undefined;
  if (cutoff !== null && until > cutoff) return undefined;
  if (floor !== null && until <= floor) return undefined;
  return { text: summary, until };
}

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

function cutToBudget(group: SummaryTurn[]): SummaryTurn[] {
  if (sizeOf(group) <= SUMMARY_INPUT_MAX_CHARS) return group;
  const share = Math.floor(SUMMARY_INPUT_MAX_CHARS / group.length);
  return group.map((t) =>
    t.content.length <= share
      ? t
      : { ...t, content: `${t.content.slice(0, share)}${TRUNCATED_MARK}` },
  );
}

export function oldestWithinCaps(rows: readonly SummaryTurn[]): SummaryTurn[] {
  const groups = byMillisecond(rows);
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
