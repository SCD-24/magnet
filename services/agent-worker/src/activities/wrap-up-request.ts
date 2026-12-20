import { withUserContext } from '@magnet/db';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import type pg from 'pg';

const WRAP_UP_ASKED =
  'SELECT wrap_up_requested_at IS NOT NULL AS asked FROM runtime.task WHERE id = $1';

export async function wrapUpAsked(
  deps: { pool: pg.Pool; logger?: { warn(obj: object, msg: string): void } },
  input: Pick<RunAgentStepInput, 'userId' | 'taskId' | 'side'>,
): Promise<boolean> {
  if (input.side === true || input.taskId === '') return false;
  try {
    const res = await withUserContext(deps.pool, input.userId, (c) =>
      c.query<{ asked: boolean }>(WRAP_UP_ASKED, [input.taskId]),
    );
    return res.rows[0]?.asked === true;
  } catch (error) {
    deps.logger?.warn({ taskId: input.taskId, error: String(error) }, 'step.wrap_up_read_failed');
    return false;
  }
}
