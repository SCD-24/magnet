import { latestAgentThread, withUserContext } from '@magnet/db';
import type { RoutineDeliveryContext, RunContext } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';
import type { CapLogger } from './agent-message-dropped.js';

const SELECT_ROUTINE = `SELECT name, delivery, delivery_room_id FROM scheduling.routine
  WHERE id = $1`;
const SELECT_MEMBERSHIP = `SELECT m.room_id FROM runtime.room_member m
  JOIN runtime.room r ON r.id = m.room_id
  WHERE m.room_id = $1 AND m.agent_id = $2 AND r.archived_at IS NULL`;

/** The dependencies of the routine delivery lookup. */
export interface RoutineDeliveryDeps {
  pool: pg.Pool;
  logger?: CapLogger;
  /** Mints the thread id of a chat delivery when the agent has no 1:1 thread yet. */
  newId?: () => string;
}

type Ids = { userId: string; agentId: string };
type RoutineRow = { name: string; delivery: string; delivery_room_id: string | null };

/** Where the routine delivers, read in the user's context; undefined when it posts nowhere. */
function readDelivery(
  deps: RoutineDeliveryDeps,
  ids: Ids,
  routineId: string,
): Promise<RoutineDeliveryContext | undefined> {
  return withUserContext(deps.pool, ids.userId, async (c) => {
    const res = await c.query<RoutineRow>(SELECT_ROUTINE, [routineId]);
    const row = res.rows[0];
    if (row === undefined) return undefined;
    const named = { routineId, routineName: row.name };
    if (row.delivery === 'chat') {
      const threadId = (await latestAgentThread(c, ids.userId, ids.agentId)) ?? newId(deps);
      return { kind: 'chat', threadId, ...named };
    }
    const roomId = row.delivery_room_id;
    if (row.delivery !== 'room' || roomId === null) return undefined;
    const member = await c.query(SELECT_MEMBERSHIP, [roomId, ids.agentId]);
    return member.rows.length === 0
      ? undefined
      : { kind: 'room', threadId: roomId, roomId, ...named };
  });
}

function newId(deps: RoutineDeliveryDeps): string {
  return (deps.newId ?? ulid)();
}

/** Logs a failed delivery lookup; the run goes on without a delivery. */
function logLookupFailure(logger: CapLogger | undefined, routineId: string, err: unknown): void {
  logger?.warn(
    {
      event: 'routine.delivery.lookup_failed',
      routineId,
      error: err instanceof Error ? err.message : String(err),
    },
    'routine delivery lookup failed; the run goes on without a delivery',
  );
}

/**
 * Where a routine run's result is delivered: `chat` to the user's latest 1:1 thread with the agent
 * (a new thread id when there is none), `room` to the routine's room while the agent is still a
 * member of it. Absent for runs-only delivery, a deleted routine, a room the agent left or that is archived, or a
 * failed lookup (logged; the run goes on).
 * @param deps - pool, optional logger and thread id factory.
 * @param ids - the task's user and agent.
 * @param routineId - the routine the task runs.
 * @returns the routineDelivery field, or nothing to add.
 */
export async function routineDelivery(
  deps: RoutineDeliveryDeps,
  ids: Ids,
  routineId: string,
): Promise<Pick<RunContext, 'routineDelivery'>> {
  try {
    const delivery = await readDelivery(deps, ids, routineId);
    return delivery === undefined ? {} : { routineDelivery: delivery };
  } catch (err) {
    logLookupFailure(deps.logger, routineId, err);
    return {};
  }
}
