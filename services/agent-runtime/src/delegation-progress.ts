import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type pg from 'pg';

const MAX_NAME_LENGTH = 64;

// What a child that was cancelled at the wait limit had done: its tool.outcome rows carry only the
// tool, the action and a status (never an input or a result), so nothing a page or a file said
// can ride along. The last row and the counts come from one scan of the child's own rows. The last
// is the latest by occurred_at (the worker's now() when the call settled); the id only breaks a
// tie, because two ulids minted in one millisecond sort in random order, not in creation order.
const SELECT_PROGRESS = `SELECT payload->>'toolRef' AS tool_ref, payload->>'action' AS action,
    payload->>'status' AS status, occurred_at, count(*) OVER () AS total,
    count(*) FILTER (WHERE payload->>'status' = 'ok') OVER () AS ok
  FROM event_log.event
  WHERE task_id = $1 AND type = '${EVENT_TYPES.toolOutcome}'
  ORDER BY occurred_at DESC, id DESC LIMIT 1`;

interface ProgressRow {
  tool_ref: string | null;
  action: string | null;
  status: string | null;
  occurred_at?: Date | string | null;
  total: string | number;
  ok: string | number;
}

/** A tool name kept to the characters a tool ref and action use, so it cannot carry a sentence. */
export function plainName(value: string | null): string {
  const name = (value ?? '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, MAX_NAME_LENGTH);
  return name === '' ? 'unknown' : name;
}

/** How far a child got, from its tool.outcome rows only: counts and the last tool, never a result. */
export interface ProgressFacts {
  total: number;
  ok: number;
  /** `<tool> <action> (<status>)`, each part kept to plain name characters. */
  last: string;
  /** When the last tool call finished (ISO 8601); undefined when the row has no readable time. */
  lastAt?: string;
}

/** The ISO time of a timestamp column value; undefined for anything that is not a valid date. */
function isoOf(value: Date | string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * The facts behind progressOf. Undefined when the child finished no tool call or the rows cannot
 * be read: callers then say nothing about progress. It carries no child content, so no taint.
 */
export async function progressFacts(
  pool: pg.Pool,
  userId: string,
  childTaskId: string,
): Promise<ProgressFacts | undefined> {
  try {
    const row = await withUserContext(pool, userId, async (c) => {
      const res = await c.query<ProgressRow>(SELECT_PROGRESS, [childTaskId]);
      return res.rows[0];
    });
    if (row === undefined) return undefined;
    const [total, ok] = [Number(row.total), Number(row.ok)];
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(ok)) return undefined;
    const last = `${plainName(row.tool_ref)} ${plainName(row.action)} (${plainName(row.status)})`;
    const lastAt = isoOf(row.occurred_at);
    return { total, ok, last, ...(lastAt === undefined ? {} : { lastAt }) };
  } catch {
    return undefined;
  }
}

/**
 * One sentence on how far a cancelled child got, from its tool.outcome rows: how many tool calls
 * finished, how many of those succeeded and which was the last. Empty when it finished none or
 * the rows cannot be read: the fixed text alone is then the answer, as before. Shared by the
 * delegate_task and spawn_subagent timeouts; it carries no taint because no child content is in it.
 */
export async function progressOf(
  pool: pg.Pool,
  userId: string,
  childTaskId: string,
): Promise<string> {
  const facts = await progressFacts(pool, userId, childTaskId);
  if (facts === undefined) return '';
  return `. Before it was cancelled it finished ${String(facts.total)} tool calls (${String(facts.ok)} ok); the last was ${facts.last}. Its own words and results are not returned.`;
}
