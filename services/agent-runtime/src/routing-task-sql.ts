import type pg from 'pg';
import type { TaskSeed } from './routing.js';

/** The insert's params with the sender task id as $13 when the task continues one's run. */
export const withParent = (
  seed: Pick<TaskSeed, 'run'>,
  ...rest: readonly unknown[][]
): unknown[] => [...rest.flat(), ...('parentTaskId' in seed.run ? [seed.run.parentTaskId] : [])];

/**
 * The task insert. A task continuing another task's run (`parentTaskId`, bound as $13: an
 * agent-message wake) inherits that task's unattended state, a routine run counting as
 * unattended, as a delegated child does: a wake from an unattended sender never makes an
 * attended task, which would let a model resume a routine the user paused (#544).
 * A sender row that is missing counts as unattended too: no state to inherit fails closed.
 */
export const insertTask = (seed: Pick<TaskSeed, 'input' | 'run'>): string => {
  const own = seed.input.unattended === true;
  const inherited =
    'parentTaskId' in seed.run
      ? ' OR COALESCE((SELECT p.unattended OR p.routine_id IS NOT NULL FROM runtime.task p WHERE p.id = $13::public.ulid), true)'
      : '';
  return `INSERT INTO runtime.task
  (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth, source_event_id, requested_by, hop, correlation_id, definition_version, inherited_taint, run_id, unattended)
  VALUES ($1, $2, $3, 'queued', $4, $5, 'normal', 0, $6, $7, $8, $9, $10, $11, $12, ${own}${inherited})
  ON CONFLICT (source_event_id, owner_agent_id) DO NOTHING RETURNING id, unattended`;
};

const MARK_WORK_ITEM =
  'UPDATE runtime.task SET work_item_id = $2, work_item_rev = $3 WHERE id = $1';

/**
 * Bind a freshly inserted wake task to the work item it is for and the revision it was shown
 * (columns of migration 0260), on the caller's transaction. Nothing for any other task.
 */
export async function markWorkItem(
  c: pg.PoolClient,
  taskId: string,
  seed: Pick<TaskSeed, 'workItem'>,
): Promise<void> {
  if (seed.workItem === undefined) return;
  await c.query(MARK_WORK_ITEM, [taskId, seed.workItem.id, seed.workItem.rev]);
}
