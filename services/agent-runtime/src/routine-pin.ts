import { withUserContext } from '@magnet/db';
import type { RuntimeActivityDeps } from './activities.js';

export const UNPINNED_ROUTINE_VERSION = 0;

const PIN_SQL = `UPDATE runtime.task SET definition_version = $2
  WHERE id = $1 AND definition_version = $3 AND routine_id IS NOT NULL`;
const READ_SQL = 'SELECT definition_version FROM runtime.task WHERE id = $1';

export interface PinFacts {
  pin: number | undefined;
  routineId: string | undefined;
}

type Ids = { userId: string; agentId: string };
type LoadedAgent = Awaited<ReturnType<RuntimeActivityDeps['agents']['getAgent']>>;

export function needsRoutinePin(facts: PinFacts | undefined): boolean {
  return facts?.routineId !== undefined && facts.pin === UNPINNED_ROUTINE_VERSION;
}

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
