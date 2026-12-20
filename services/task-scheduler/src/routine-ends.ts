import type pg from 'pg';

const SELECT_ENDS_AT = 'SELECT ends_at FROM scheduling.routine WHERE id = $1';

export interface RoutineEnd {
  ends_at?: Date | null;
}

export function isEnded(routine: RoutineEnd, now: Date): boolean {
  return routine.ends_at != null && routine.ends_at.getTime() <= now.getTime();
}

export async function routineEnded(
  c: pg.PoolClient,
  routineId: string,
  now: Date,
): Promise<boolean> {
  const res = await c.query<{ ends_at: Date | null }>(SELECT_ENDS_AT, [routineId]);
  const row = res.rows[0];
  return row !== undefined && isEnded(row, now);
}
