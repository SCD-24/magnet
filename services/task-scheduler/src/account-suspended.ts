import type pg from 'pg';

// SECURITY DEFINER read (0136); scheduler_service may execute it from 0252. No row reads 'pending'.
// 0313 derives 'erasure_pending' from an open erasure request (pending or running).
const ACCOUNT_STATUS = 'SELECT registry.get_account_status($1) AS status';

/**
 * The statuses that do NOT stop a run: an explicit allow-list, so a status added later (such as
 * 'erasure_pending', 0313) blocks until someone decides it should not. Pending and rejected are
 * not gated here (an admin with a rejected status may still use the API, see platform-api
 * account-gate.ts).
 */
const RUNNABLE_STATUSES: ReadonlySet<string> = new Set(['approved', 'pending', 'rejected']);

/**
 * Whether the account is blocked from new runs: suspended (approved beyond the account cap, 0250)
 * or erasure_pending (an open erasure request, 0313), and any status this file does not know. While
 * it is, the scheduler starts no new run for the user's agents; restoring the account or
 * cancelling the erasure request resumes them. Only approved, pending and rejected are let
 * through (an allow-list). A lookup error propagates, so the caller's transaction rolls back and
 * the firing is retried on the next tick or drain. An empty result (never expected: the function
 * always returns one row) counts as blocked, never as approved.
 * @param c - a client inside the caller's user-scoped transaction.
 * @param userId - the account to check.
 * @returns true when the account is blocked (suspended, erasure_pending or unknown).
 */
export async function accountSuspended(c: pg.PoolClient, userId: string): Promise<boolean> {
  const res = await c.query<{ status: string }>(ACCOUNT_STATUS, [userId]);
  const status = res.rows[0]?.status;
  return status === undefined || !RUNNABLE_STATUSES.has(status);
}

const INSERT_SUSPENDED_SKIP = `INSERT INTO scheduling.suspended_skip (trigger_id, matched_event_id, user_id)
  VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`;
const FIND_SUSPENDED_SKIP = `SELECT 1 FROM scheduling.suspended_skip
  WHERE trigger_id = $1 AND matched_event_id = $2`;

/** The trigger and, for an event fire, the event it matched. */
export interface SkipTarget {
  userId: string;
  triggerId: string;
  matchedEventId?: string | undefined;
}

/**
 * Drop a fire for a suspended account. An event fire is recorded in scheduling.suspended_skip
 * (0253), in the caller's transaction, so the same event never starts a run after the restore.
 * A schedule fire records nothing: its slot is already consumed. A lookup error propagates.
 * @param c - a client inside the caller's user-scoped transaction.
 * @param t - the trigger and the matched event, if any.
 * @returns true when the account is suspended (create no task).
 */
export async function skipIfSuspended(c: pg.PoolClient, t: SkipTarget): Promise<boolean> {
  if (!(await accountSuspended(c, t.userId))) return false;
  if (t.matchedEventId !== undefined) {
    await c.query(INSERT_SUSPENDED_SKIP, [t.triggerId, t.matchedEventId, t.userId]);
  }
  return true;
}

/**
 * Whether this (trigger, matched event) was dropped while the account was suspended.
 * @param c - a client inside the caller's user-scoped transaction.
 * @param triggerId - the trigger.
 * @param matchedEventId - the matched event.
 * @returns true when a suspended-skip row exists.
 */
export async function skippedWhileSuspended(
  c: pg.PoolClient,
  triggerId: string,
  matchedEventId: string,
): Promise<boolean> {
  const res = await c.query(FIND_SUSPENDED_SKIP, [triggerId, matchedEventId]);
  return (res.rowCount ?? 0) > 0;
}
