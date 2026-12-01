import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { UNFINISHED_LIST } from './thread-turn.js';

/** What the coordinator's workflow gives requestWrapUp. */
export interface RequestWrapUpInput {
  userId: string;
  /** The coordinator's own task: only its direct children can be asked. */
  parentTaskId: string;
  childTaskId: string;
}

/** `requested` is false when the child is not this task's, has ended, or was already asked. */
export interface RequestWrapUpResult {
  requested: boolean;
}

/** The activity served on the agent-runtime task queue. */
export interface WrapUpActivities {
  /** Ask a running child of the caller's task to wrap up; sets the flag at most once. */
  requestWrapUp(input: RequestWrapUpInput): Promise<RequestWrapUpResult>;
}

// Set once (the first request keeps its time), only on an unfinished direct child of the asking
// task. Rows of other users are invisible under row-level security.
const REQUEST_WRAP_UP = `UPDATE runtime.task SET wrap_up_requested_at = now()
  WHERE id = $1 AND parent_task_id = $2 AND wrap_up_requested_at IS NULL
    AND status IN (${UNFINISHED_LIST})`;

/**
 * Create the requestWrapUp activity (#884 B2a). It only records the request: nothing reads the
 * flag yet, so a child behaves exactly as before.
 * @param deps - the pool (runtime_service).
 * @returns the activity implementation.
 */
export function wrapUpActivities(deps: { pool: pg.Pool }): WrapUpActivities {
  return {
    requestWrapUp: async ({ userId, parentTaskId, childTaskId }) => {
      const res = await withUserContext(deps.pool, userId, (c) =>
        c.query(REQUEST_WRAP_UP, [childTaskId, parentTaskId]),
      );
      return { requested: (res.rowCount ?? 0) > 0 };
    },
  };
}
