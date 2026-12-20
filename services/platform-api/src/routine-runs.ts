import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { decodeTime } from 'ulid';

export interface RoutineRunJson {
  task_id: string | null;
  status: string | null;
  started_at: string;
  finished_at: string | null;
  skipped: boolean;
  reason: string | null;
  thread_id: string | null;
}

export interface RunRow {
  key: string;
  task_id: string | null;
  status: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  skipped: boolean;
  reason: string | null;
  thread_id: string | null;
}

export const ROUTINE_OWNED_SQL = 'SELECT 1 FROM scheduling.routine WHERE id = $1 AND user_id = $2';

export const RUNS_SQL = `SELECT key, task_id, status, started_at, finished_at, skipped, reason, thread_id FROM (
  SELECT t.id AS key, t.id AS task_id, t.status, created.occurred_at AS started_at,
    done.occurred_at AS finished_at, false AS skipped, NULL::text AS reason,
    created.payload->>'threadId' AS thread_id
  FROM runtime.task t
  LEFT JOIN LATERAL (SELECT e.occurred_at, e.payload FROM event_log.event e
    WHERE e.user_id = t.user_id AND e.task_id = t.id AND e.type = '${EVENT_TYPES.taskCreated}'
    ORDER BY e.id LIMIT 1) created ON true
  LEFT JOIN LATERAL (SELECT e.occurred_at FROM event_log.event e
    WHERE e.user_id = t.user_id AND e.task_id = t.id
      AND e.type IN ('${EVENT_TYPES.taskCompleted}', '${EVENT_TYPES.taskFailed}')
    ORDER BY e.id DESC LIMIT 1) done ON true
  WHERE t.user_id = $1 AND t.routine_id = $2 AND ($3::text IS NULL OR t.id < $3)
  UNION ALL
  SELECT s.id, NULL::text, 'skipped', s.occurred_at, s.occurred_at, true,
    s.payload->>'reason', NULL::text
  FROM event_log.event s
  WHERE s.user_id = $1 AND s.type = '${EVENT_TYPES.routineRunSkipped}' AND s.payload->>'routineId' = $2
    AND ($3::text IS NULL OR s.id < $3)
) runs ORDER BY key DESC LIMIT $4`;

export async function readRuns(
  c: pg.PoolClient,
  userId: string,
  routineId: string,
  after: string | null,
  limit: number,
): Promise<{ runs: RoutineRunJson[]; nextAfter: string | null } | null> {
  const owned = await c.query(ROUTINE_OWNED_SQL, [routineId, userId]);
  if ((owned.rowCount ?? 0) === 0) return null;
  const rows = await c.query<RunRow>(RUNS_SQL, [userId, routineId, after, limit]);
  const last = rows.rows[rows.rows.length - 1];
  const nextAfter = rows.rows.length === limit && last !== undefined ? last.key : null;
  return { runs: rows.rows.map(toRunJson), nextAfter };
}

export function toRunJson(r: RunRow): RoutineRunJson {
  const started = r.started_at ?? new Date(decodeTime(r.key));
  return {
    task_id: r.task_id,
    status: r.status,
    started_at: started.toISOString(),
    finished_at: r.finished_at === null ? null : r.finished_at.toISOString(),
    skipped: r.skipped,
    reason: r.reason,
    thread_id: r.thread_id,
  };
}
