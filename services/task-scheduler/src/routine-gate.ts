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

/** Rolling window over which routine run caps are counted (24h). */
export const ROUTINE_CAP_WINDOW_MS = 86_400_000;
const ULID_TIME_LEN = 10;
const ULID_RANDOM_LEN = 16;
const LOCK_ROUTINE_PREFIX = 'task-scheduler:routine:';
const LOCK_USER_ROUTINES_PREFIX = 'task-scheduler:routine-user:';
// Task ids are ULIDs: the lower id bound ($3) is the start of the 24h window.
const COUNT_ROUTINE_RUNS = `SELECT count(*)::int AS n FROM runtime.task
  WHERE user_id = $1 AND routine_id = $2 AND id >= $3`;
const COUNT_USER_ROUTINE_RUNS = `SELECT count(*)::int AS n FROM runtime.task
  WHERE user_id = $1 AND routine_id IS NOT NULL AND id >= $2`;
const ACTIVE_ROUTINE_TASK = `SELECT 1 FROM runtime.task
  WHERE user_id = $1 AND routine_id = $2 AND status IN ('queued', 'running') LIMIT 1`;

/** The routine a fire belongs to, and the event (if any) that matched it. */
export interface GateTarget {
  userId: string;
  agentId: string;
  routineId: string;
  matchedEventId?: string | undefined;
}

/** Optional cap overrides; defaults come from config. */
export interface CapOverrides {
  routineMaxRunsPerDay?: number | undefined;
  userRoutineMaxRunsPerDay?: number | undefined;
}

/** Exclusive ULID upper bound: ids below it were created before `ms`. */
export function idFloor(ms: number): string {
  return encodeTime(Math.max(ms, 0), ULID_TIME_LEN) + '0'.repeat(ULID_RANDOM_LEN);
}

/**
 * Whether the routine still has a queued or running task. Serialised per routine so two
 * concurrent fires cannot both see "idle".
 */
async function routineBusy(c: pg.PoolClient, g: GateTarget): Promise<boolean> {
  await c.query(LOCK, [`${LOCK_ROUTINE_PREFIX}${g.routineId}`]);
  const res = await c.query(ACTIVE_ROUTINE_TASK, [g.userId, g.routineId]);
  return (res.rowCount ?? 0) > 0;
}

/**
 * Which routine run cap (if any) is already reached over the trailing 24h, counted in SQL from
 * the task ULID time. Serialised per routine and per user so concurrent fires cannot overshoot.
 */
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

/**
 * Gate a routine fire: a routine whose end time has passed (reason 'ended'), overlap policy
 * 'skip' (previous task still queued or running) and the rolling 24h per-routine / per-user run
 * caps. A blocked fire appends routine.run.skipped.
 * @returns true when the fire is blocked (a skip event was recorded; create no task).
 */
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
