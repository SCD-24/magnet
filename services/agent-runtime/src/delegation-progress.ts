import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type pg from 'pg';

const MAX_NAME_LENGTH = 64;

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

export function plainName(value: string | null): string {
  const name = (value ?? '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, MAX_NAME_LENGTH);
  return name === '' ? 'unknown' : name;
}

export interface ProgressFacts {
  total: number;
  ok: number;
  last: string;
  lastAt?: string;
}

function isoOf(value: Date | string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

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

export async function progressOf(
  pool: pg.Pool,
  userId: string,
  childTaskId: string,
): Promise<string> {
  const facts = await progressFacts(pool, userId, childTaskId);
  if (facts === undefined) return '';
  return `. Before it was cancelled it finished ${String(facts.total)} tool calls (${String(facts.ok)} ok); the last was ${facts.last}. Its own words and results are not returned.`;
}
