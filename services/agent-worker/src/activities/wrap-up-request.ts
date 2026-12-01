import { withUserContext } from '@magnet/db';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import type pg from 'pg';

// The flag agent-runtime's requestWrapUp sets once on a running child (#884). The worker role may
// SELECT this one column (0301); rows of other users are invisible under row-level security.
const WRAP_UP_ASKED =
  'SELECT wrap_up_requested_at IS NOT NULL AS asked FROM runtime.task WHERE id = $1';

/**
 * Whether the task's coordinator asked it to wrap up. Read at the start of each round. A side
 * question and a call outside a task are never asked. A failed read is not a request and never
 * fails the step: the flag only shortens work, so missing it once costs one more round.
 * @param deps - the pool and an optional logger.
 * @param input - the step's user, task and side flag.
 * @returns true when the flag is set.
 */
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
