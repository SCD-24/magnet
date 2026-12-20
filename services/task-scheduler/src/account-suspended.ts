import type pg from 'pg';

const ACCOUNT_STATUS = 'SELECT registry.get_account_status($1) AS status';

const RUNNABLE_STATUSES: ReadonlySet<string> = new Set(['approved', 'pending', 'rejected']);

export async function accountSuspended(c: pg.PoolClient, userId: string): Promise<boolean> {
  const res = await c.query<{ status: string }>(ACCOUNT_STATUS, [userId]);
  const status = res.rows[0]?.status;
  return status === undefined || !RUNNABLE_STATUSES.has(status);
}

const INSERT_SUSPENDED_SKIP = `INSERT INTO scheduling.suspended_skip (trigger_id, matched_event_id, user_id)
  VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`;
const FIND_SUSPENDED_SKIP = `SELECT 1 FROM scheduling.suspended_skip
  WHERE trigger_id = $1 AND matched_event_id = $2`;

export interface SkipTarget {
  userId: string;
  triggerId: string;
  matchedEventId?: string | undefined;
}

export async function skipIfSuspended(c: pg.PoolClient, t: SkipTarget): Promise<boolean> {
  if (!(await accountSuspended(c, t.userId))) return false;
  if (t.matchedEventId !== undefined) {
    await c.query(INSERT_SUSPENDED_SKIP, [t.triggerId, t.matchedEventId, t.userId]);
  }
  return true;
}

export async function skippedWhileSuspended(
  c: pg.PoolClient,
  triggerId: string,
  matchedEventId: string,
): Promise<boolean> {
  const res = await c.query(FIND_SUSPENDED_SKIP, [triggerId, matchedEventId]);
  return (res.rowCount ?? 0) > 0;
}
