import { withUserContext } from '@magnet/db';
import type { RequestWrapUpInput, RequestWrapUpResult } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { UNFINISHED_LIST } from './thread-turn.js';

export interface WrapUpActivities {
  requestWrapUp(input: RequestWrapUpInput): Promise<RequestWrapUpResult>;
}

const REQUEST_WRAP_UP = `UPDATE runtime.task SET wrap_up_requested_at = now()
  WHERE id = $1 AND parent_task_id = $2 AND wrap_up_requested_at IS NULL
    AND status IN (${UNFINISHED_LIST})`;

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
