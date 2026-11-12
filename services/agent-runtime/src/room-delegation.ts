import { withUserContext } from '@magnet/db';
import { MAX_ROOM_DELEGATION_DEPTH } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { loadRoom } from './room-routing.js';
import type { RoomInfo } from './room-routing.js';
import type { RoutingDeps } from './routing.js';

/** Refusal of a room delegation by an agent that is not the room's current lead (Guard reason). */
export const ROOM_DELEGATE_NOT_LEAD =
  'room_delegate_not_lead: only the room lead can delegate tasks in this room';
/** Refusal of a room delegation to an agent that is not another current member (Guard reason). */
export const ROOM_DELEGATE_NOT_MEMBER =
  'room_delegate_not_member: the recipient is not another member of this room';
/** Refusal of a delegation by a task that was itself delegated out of a room (Guard reason). */
export const ROOM_DELEGATION_DEPTH_EXCEEDED =
  'room_delegation_depth_exceeded: a task delegated from a room cannot delegate again';

/** Room depth of a task delegated out of a room: one step below the room task that delegated it. */
const DELEGATED_FROM_ROOM_DEPTH = 1;

// The room a task runs in: the thread of its own task.created event (written by agent-runtime as
// a system event) when that thread is one of the user's rooms, whatever the task's chain (a
// keep-awake check task has none). The same read as the Guard's.
const SELECT_TASK_ROOM = `SELECT r.id::text AS room_id
  FROM runtime.task t
  JOIN event_log.event e ON e.task_id = t.id AND e.user_id = t.user_id
    AND e.type = 'task.created' AND e.source = 'agent-runtime' AND e.trust = 'system'
  JOIN runtime.room r ON r.id::text = e.payload->>'threadId' AND r.user_id = t.user_id
  WHERE t.id = $1::text LIMIT 1`;

const SELECT_TASK_PARENT =
  'SELECT parent_task_id::text AS parent FROM runtime.task WHERE id = $1::text';

/** Where a delegating task sits relative to rooms. */
export interface RoomDelegationFacts {
  /** The room the task runs in, with its current lead and members; undefined outside rooms. */
  room: RoomInfo | undefined;
  /** True when the task's parent task is a room task (it was delegated out of a room). */
  parentInRoom: boolean;
}

/** The room id of a task, on the caller's transaction; undefined when it is not a room task. */
async function roomIdOf(c: pg.PoolClient, taskId: string): Promise<string | undefined> {
  const res = await c.query<{ room_id: string }>(SELECT_TASK_ROOM, [taskId]);
  return res.rows[0]?.room_id;
}

/**
 * Whether the task's parent task is a room task, on the caller's transaction. Exported so a spawn
 * is placed by the same read as a delegation: a task delegated out of a room does neither.
 */
export async function parentInRoomOf(c: pg.PoolClient, taskId: string): Promise<boolean> {
  const res = await c.query<{ parent: string | null }>(SELECT_TASK_PARENT, [taskId]);
  const parent = res.rows[0]?.parent ?? null;
  return parent !== null && (await roomIdOf(c, parent)) !== undefined;
}

/**
 * The room facts of a delegating task, read from the database (never from the caller). Any read
 * error is thrown, never taken as "not in a room".
 * @param deps - the pool.
 * @param userId - tenant id.
 * @param taskId - the delegating task.
 */
export async function roomDelegationFacts(
  deps: Pick<RoutingDeps, 'pool'>,
  userId: string,
  taskId: string,
): Promise<RoomDelegationFacts> {
  const ids = await withUserContext(deps.pool, userId, async (c) => ({
    roomId: await roomIdOf(c, taskId),
    parentInRoom: await parentInRoomOf(c, taskId),
  }));
  const room = ids.roomId === undefined ? undefined : await loadRoom(deps, userId, ids.roomId);
  return { room, parentInRoom: ids.parentInRoom };
}

/**
 * Whether a task may not delegate because it was delegated out of a room.
 * @param parentInRoom - the task's parent task is a room task.
 */
export function delegatedFromRoomTooDeep(parentInRoom: boolean): boolean {
  return parentInRoom && DELEGATED_FROM_ROOM_DEPTH + 1 > MAX_ROOM_DELEGATION_DEPTH;
}

/**
 * Whether the recipient is a current member of the room other than the sender.
 * @param room - the room with its current members.
 * @param senderId - the delegating agent.
 * @param recipientId - the resolved recipient; undefined when its handle names no agent.
 */
export function isOtherMember(
  room: RoomInfo,
  senderId: string,
  recipientId: string | undefined,
): recipientId is string {
  if (recipientId === undefined || recipientId === senderId) return false;
  return room.members.some((m) => m.agentId === recipientId);
}

/** A delegating turn: its user, agent and task, the room of its thread and the agent's targets. */
interface DelegatingTurn {
  userId: string;
  agentId: string;
  taskId: string | undefined;
  room: RoomInfo | undefined;
  canDelegateTo: string[] | undefined;
}

/**
 * Where a turn delegates from. A task's place is read as prepareDelegation (and the Guard) read
 * it, from the task's own task.created thread; a turn without a task is placed by its thread.
 */
async function placeOf(
  deps: Pick<RoutingDeps, 'pool'>,
  turn: DelegatingTurn,
): Promise<RoomDelegationFacts> {
  if (turn.taskId === undefined) return { room: turn.room, parentInRoom: false };
  return roomDelegationFacts(deps, turn.userId, turn.taskId);
}

/**
 * The agents a turn may delegate to. In a room: the other current members when the agent is
 * the room's current lead, else none (canDelegateTo does not apply there). Outside rooms: the
 * agent's canDelegateTo, except for a task delegated out of a room, which may not delegate.
 * @param deps - the pool.
 * @param turn - the user, agent, task, the room of the turn's thread and the agent's targets.
 * @param place - the turn's place when the caller already read it (roomDelegationFacts of its
 *   task); read here when unset.
 */
export async function delegationTargets(
  deps: Pick<RoutingDeps, 'pool'>,
  turn: DelegatingTurn,
  place: Promise<RoomDelegationFacts> | RoomDelegationFacts = placeOf(deps, turn),
): Promise<string[]> {
  const { room, parentInRoom } = await place;
  const { agentId } = turn;
  if (room !== undefined) {
    if (room.leadAgentId !== agentId) return [];
    return room.members.map((m) => m.agentId).filter((id) => id !== agentId);
  }
  return delegatedFromRoomTooDeep(parentInRoom) ? [] : (turn.canDelegateTo ?? []);
}
