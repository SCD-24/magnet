import type pg from 'pg';
import { recordDropped } from './agent-message-dropped.js';
import { holdIfPaused } from './room-pause-state.js';
import { archivedOn } from './thread-archived.js';
import type { RoutingDeps, TaskSeed } from './routing.js';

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
 * The same task also stores the routine its parent runs for or descends from
 * (`origin_routine_id`, migration 0304), so the Guard reads the routine's grant for a wake of a
 * routine run as it does for the run itself (#860 M1); a task with no parent stores none.
 */
export const insertTask = (seed: Pick<TaskSeed, 'input' | 'run'>): string => {
  const own = seed.input.unattended === true;
  const inherited =
    'parentTaskId' in seed.run
      ? ' OR COALESCE((SELECT p.unattended OR p.routine_id IS NOT NULL FROM runtime.task p WHERE p.id = $13::public.ulid), true)'
      : '';
  const origin = 'parentTaskId' in seed.run ? ', origin_routine_id' : '';
  const originValue =
    'parentTaskId' in seed.run
      ? ', (SELECT COALESCE(p.routine_id, p.origin_routine_id) FROM runtime.task p WHERE p.id = $13::public.ulid)'
      : '';
  return `INSERT INTO runtime.task
  (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth, source_event_id, requested_by, hop, correlation_id, definition_version, inherited_taint, run_id, unattended${origin})
  VALUES ($1, $2, $3, 'queued', $4, $5, 'normal', 0, $6, $7, $8, $9, $10, $11, $12, ${own}${inherited}${originValue})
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

// Serializes wake-cap checks per conversation so concurrent deliveries cannot overshoot.
export const LOCK_CORRELATION = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

// A sub-agent's child task carries its parent's correlation id (the Guard reads the room chain from
// it) but is internal work of one agent's task, not a wake of another agent: it is not counted.
export const COUNT_CORRELATION_TASKS = `SELECT count(*)::int AS n FROM runtime.task t
  WHERE t.correlation_id = $1
    AND NOT EXISTS (SELECT 1 FROM runtime.sub_agent s WHERE s.child_task_id = t.id)`;

export const SELECT_TASK =
  'SELECT id, unattended FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2';

/** Whether the seed's conversation is at its wake cap and this seed has no task yet. */
async function wakeCapped(c: pg.PoolClient, seed: TaskSeed): Promise<boolean> {
  const { wakeCap, correlationId, row, agentId } = seed;
  if (wakeCap === undefined || correlationId === null) return false;
  await c.query(LOCK_CORRELATION, [correlationId]);
  const own = await c.query(SELECT_TASK, [row.id, agentId]);
  if (own.rows.length > 0) return false;
  const count = await c.query<{ n: number }>(COUNT_CORRELATION_TASKS, [correlationId]);
  return (count.rows[0]?.n ?? 0) >= wakeCap.limit;
}

/** Whether the seed's gate lets the task be created; a task that exists (a replay) is never gated. */
async function admitted(c: pg.PoolClient, seed: TaskSeed): Promise<boolean> {
  if (seed.admit === undefined) return true;
  const own = await c.query(SELECT_TASK, [seed.row.id, seed.agentId]);
  return own.rows.length > 0 || (await seed.admit(c));
}

/**
 * Whether the seed's room is paused by the user: the wake is held (recorded) instead of creating a
 * task. A task that exists (a replay) is never held. Runs before the wake cap and the gate, so a
 * held wake charges no wake budget.
 */
async function heldByPause(c: pg.PoolClient, deps: RoutingDeps, seed: TaskSeed): Promise<boolean> {
  const own = await c.query(SELECT_TASK, [seed.row.id, seed.agentId]);
  if (own.rows.length > 0) return false;
  const { row, agentId } = seed;
  const wake = { userId: row.user_id, roomId: seed.input.threadId, sourceEventId: row.id, agentId };
  return holdIfPaused(c, deps, wake);
}

/**
 * Whether the seed asks for no task in an archived thread (`skipIfArchived`) and its thread, or room,
 * is archived now: read on the insert's own transaction, so a chat archived after the subscriber's
 * early check, before the insert, still gets no task. A task that exists (a replay) is never refused.
 */
async function archivedAtInsert(c: pg.PoolClient, deps: RoutingDeps, seed: TaskSeed) {
  if (seed.skipIfArchived !== true) return false;
  const own = await c.query(SELECT_TASK, [seed.row.id, seed.agentId]);
  if (own.rows.length > 0 || !(await archivedOn(c, seed.row.user_id, seed.input.threadId))) {
    return false;
  }
  const what = { event: 'task.thread_archived', eventId: seed.row.id, agentId: seed.agentId };
  deps.logger.info(what, 'no task: the thread was archived before the insert');
  return true;
}

/** Why no task is created: the room is paused (held), the wake cap is reached, or the gate refuses. */
export type Refusal = 'paused' | 'capped' | 'gated' | 'archived';

/**
 * Why no task is created for the seed, undefined when one may be: the thread is archived (when
 * the seed asks for that check), the room is paused (the wake is
 * held, recorded), the conversation is at its wake cap (recorded), or the gate refuses.
 */
export async function refused(
  c: pg.PoolClient,
  deps: RoutingDeps,
  seed: TaskSeed,
): Promise<Refusal | undefined> {
  if (await archivedAtInsert(c, deps, seed)) return 'archived';
  if (await heldByPause(c, deps, seed)) return 'paused';
  if (!(await wakeCapped(c, seed))) return (await admitted(c, seed)) ? undefined : 'gated';
  if (seed.wakeCap !== undefined) await recordDropped(c, deps.newId, seed.wakeCap.dropped);
  return 'capped';
}
