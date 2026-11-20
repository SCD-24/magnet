import type pg from 'pg';

const SELECT_ENDS_AT = 'SELECT ends_at FROM scheduling.routine WHERE id = $1';

/** The routine column that bounds its life; `null` (or absent) means it never ends. */
export interface RoutineEnd {
  ends_at?: Date | null;
}

/**
 * Whether the routine's end time has passed. An ended routine is treated like a disabled one;
 * its row is never changed by the scheduler.
 * @param routine - anything carrying the routine's `ends_at`.
 * @param now - the current time.
 * @returns true when `ends_at` is set and is not after `now`.
 */
export function isEnded(routine: RoutineEnd, now: Date): boolean {
  return routine.ends_at != null && routine.ends_at.getTime() <= now.getTime();
}

/**
 * Read the routine's `ends_at` and report whether it has passed.
 * @param c - a client inside the fire transaction.
 * @param routineId - the routine.
 * @param now - the current time.
 * @returns true when the routine has ended; false for a missing row or a NULL end time.
 */
export async function routineEnded(
  c: pg.PoolClient,
  routineId: string,
  now: Date,
): Promise<boolean> {
  const res = await c.query<{ ends_at: Date | null }>(SELECT_ENDS_AT, [routineId]);
  const row = res.rows[0];
  return row !== undefined && isEnded(row, now);
}
