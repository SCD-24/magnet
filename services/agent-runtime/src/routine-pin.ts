import { withUserContext } from '@magnet/db';
import type { RuntimeActivityDeps } from './activities.js';

/**
 * The definition version task-scheduler stamps on a routine task: not yet pinned. The scheduler
 * does not read the registry, so the run is pinned here, at its first turn.
 */
export const UNPINNED_ROUTINE_VERSION = 0;

/** Pins only a routine task still at the unpinned stamp; a task already pinned is left alone. */
const PIN_SQL = `UPDATE runtime.task SET definition_version = $2
  WHERE id = $1 AND definition_version = $3 AND routine_id IS NOT NULL`;
const READ_SQL = 'SELECT definition_version FROM runtime.task WHERE id = $1';

/** The pin facts of a task row: its stored definition version and routine. */
export interface PinFacts {
  pin: number | undefined;
  routineId: string | undefined;
}

type Ids = { userId: string; agentId: string };
type LoadedAgent = Awaited<ReturnType<RuntimeActivityDeps['agents']['getAgent']>>;

/** Whether the task is a routine task still awaiting its pin. */
export function needsRoutinePin(facts: PinFacts | undefined): boolean {
  return facts?.routineId !== undefined && facts.pin === UNPINNED_ROUTINE_VERSION;
}

/**
 * Pin a routine task to `version` unless it is already pinned, and return the version the row
 * holds afterwards: `version`, or the one a concurrent start pinned first.
 * @param deps - the runtime activity deps (the pool, as the task's user).
 * @param userId - the task's user, for row-level security.
 * @param taskId - the routine task.
 * @param version - the agent's active definition version.
 */
export function pinRoutineVersion(
  deps: Pick<RuntimeActivityDeps, 'pool'>,
  userId: string,
  taskId: string,
  version: number,
): Promise<number | undefined> {
  return withUserContext(deps.pool, userId, async (c) => {
    await c.query(PIN_SQL, [taskId, version, UNPINNED_ROUTINE_VERSION]);
    const res = await c.query<{ definition_version: number | null }>(READ_SQL, [taskId]);
    return res.rows[0]?.definition_version ?? undefined;
  });
}

/**
 * The agent of a routine task stamped 0: loads the active definition, pins the task row to its
 * version, and returns the agent at the version the row holds afterwards, so the worker proposes
 * the version the Policy Guard reads from the row. A registry that reports no version leaves the
 * row unpinned (the Guard then blocks, as before). Registry errors propagate as for any task.
 * @param deps - the runtime activity deps.
 * @param ids - the task's user and owner agent.
 * @param taskId - the routine task.
 */
export async function loadRoutineAgent(
  deps: RuntimeActivityDeps,
  ids: Ids,
  taskId: string,
): Promise<LoadedAgent> {
  const active = await deps.agents.getAgent(ids);
  const version = Number(active.definitionVersion ?? '');
  if (!Number.isInteger(version) || version <= UNPINNED_ROUTINE_VERSION) {
    deps.logger?.warn({ event: 'routine.pin.no_version', taskId }, 'routine task left unpinned');
    return active;
  }
  const stored = await pinRoutineVersion(deps, ids.userId, taskId, version);
  if (stored === undefined || stored === version || stored <= UNPINNED_ROUTINE_VERSION) {
    return active;
  }
  return deps.agents.getAgent({ ...ids, definitionVersion: stored });
}
