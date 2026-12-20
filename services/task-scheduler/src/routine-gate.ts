import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type { RoutineRunSkippedPayload, RoutineRunSkipReason } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { encodeTime } from 'ulid';
import {
  DEFAULT_ROUTINE_MAX_RUNS_PER_DAY,
  DEFAULT_USER_ROUTINE_MAX_RUNS_PER_DAY,
} from './config.js';
import { INSERT_EVENT, LOCK } from './fire-sql.js';
import { routineEnded } from './routine-ends.js';

export const ROUTINE_CAP_WINDOW_MS = 86_400_000;
const ULID_TIME_LEN = 10;
const ULID_RANDOM_LEN = 16;
const LOCK_ROUTINE_PREFIX = 'task-scheduler:routine:';
const LOCK_USER_ROUTINES_PREFIX = 'task-scheduler:routine-user:';
const COUNT_ROUTINE_RUNS = `SELECT count(*)::int AS n FROM runtime.task
  WHERE user_id = $1 AND routine_id = $2 AND id >= $3`;
const COUNT_USER_ROUTINE_RUNS = `SELECT count(*)::int AS n FROM runtime.task
  WHERE user_id = $1 AND routine_id IS NOT NULL AND id >= $2`;
const ACTIVE_ROUTINE_TASK = `SELECT 1 FROM runtime.task
  WHERE user_id = $1 AND routine_id = $2 AND status IN ('queued', 'running') LIMIT 1`;

export interface GateTarget {
  userId: string;
  agentId: string;
  routineId: string;
  matchedEventId?: string | undefined;
}

export interface CapOverrides {
  routineMaxRunsPerDay?: number | undefined;
  userRoutineMaxRunsPerDay?: number | undefined;
}

export function idFloor(ms: number): string {
  return encodeTime(Math.max(ms, 0), ULID_TIME_LEN) + '0'.repeat(ULID_RANDOM_LEN);
}

async function routineBusy(c: pg.PoolClient, g: GateTarget): Promise<boolean> {
  await c.query(LOCK, [`${LOCK_ROUTINE_PREFIX}${g.routineId}`]);
  const res = await c.query(ACTIVE_ROUTINE_TASK, [g.userId, g.routineId]);
  return (res.rowCount ?? 0) > 0;
}

async function capReached(
  c: pg.PoolClient,
  g: GateTarget,
  now: Date,
  caps: CapOverrides,
): Promise<RoutineRunSkipReason | null> {
  const floor = idFloor(now.getTime() - ROUTINE_CAP_WINDOW_MS);
  const perRoutine = await c.query<{ n: number }>(COUNT_ROUTINE_RUNS, [
    g.userId,
    g.routineId,
    floor,
  ]);
  const routineCap = caps.routineMaxRunsPerDay ?? DEFAULT_ROUTINE_MAX_RUNS_PER_DAY;
  if ((perRoutine.rows[0]?.n ?? 0) >= routineCap) return 'cap_routine';
  await c.query(LOCK, [`${LOCK_USER_ROUTINES_PREFIX}${g.userId}`]);
  const perUser = await c.query<{ n: number }>(COUNT_USER_ROUTINE_RUNS, [g.userId, floor]);
  const userCap = caps.userRoutineMaxRunsPerDay ?? DEFAULT_USER_ROUTINE_MAX_RUNS_PER_DAY;
  return (perUser.rows[0]?.n ?? 0) >= userCap ? 'cap_user' : null;
}

async function insertSkipped(
  c: pg.PoolClient,
  g: GateTarget,
  newId: () => string,
  reason: RoutineRunSkipReason,
): Promise<void> {
  const skipped: RoutineRunSkippedPayload = {
    routineId: g.routineId,
    reason,
    ...(g.matchedEventId === undefined ? {} : { matchedEventId: g.matchedEventId }),
  };
  const params = [newId(), g.agentId, null, EVENT_TYPES.routineRunSkipped];
  await c.query(INSERT_EVENT, [...params, JSON.stringify(skipped), g.userId]);
}

export async function routineBlocked(
  c: pg.PoolClient,
  g: GateTarget,
  now: Date,
  caps: CapOverrides,
  newId: () => string,
): Promise<boolean> {
  const reason = (await routineEnded(c, g.routineId, now))
    ? 'ended'
    : (await routineBusy(c, g))
      ? 'overlap'
      : await capReached(c, g, now, caps);
  if (reason === null) return false;
  await insertSkipped(c, g, newId, reason);
  return true;
}
