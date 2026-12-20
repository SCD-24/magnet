import { withUserContext } from '@magnet/db';
import { MAX_ROOM_DELEGATION_DEPTH } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { loadRoom } from './room-routing.js';
import type { RoomInfo } from './room-routing.js';
import type { RoutingDeps } from './routing.js';

export const ROOM_DELEGATE_NOT_LEAD =
  'room_delegate_not_lead: only the room lead can delegate tasks in this room';
export const ROOM_DELEGATE_NOT_MEMBER =
  'room_delegate_not_member: the recipient is not another member of this room';
export const ROOM_DELEGATION_DEPTH_EXCEEDED =
  'room_delegation_depth_exceeded: a task delegated from a room cannot delegate again';

const DELEGATED_FROM_ROOM_DEPTH = 1;

const SELECT_TASK_ROOM = `SELECT r.id::text AS room_id
  FROM runtime.task t
  JOIN event_log.event e ON e.task_id = t.id AND e.user_id = t.user_id
    AND e.type = 'task.created' AND e.source = 'agent-runtime' AND e.trust = 'system'
  JOIN runtime.room r ON r.id::text = e.payload->>'threadId' AND r.user_id = t.user_id
  WHERE t.id = $1::text LIMIT 1`;

const SELECT_TASK_PARENT =
  'SELECT parent_task_id::text AS parent FROM runtime.task WHERE id = $1::text';

export interface RoomDelegationFacts {
  room: RoomInfo | undefined;
  parentInRoom: boolean;
}

async function roomIdOf(c: pg.PoolClient, taskId: string): Promise<string | undefined> {
  const res = await c.query<{ room_id: string }>(SELECT_TASK_ROOM, [taskId]);
  return res.rows[0]?.room_id;
}

export async function parentInRoomOf(c: pg.PoolClient, taskId: string): Promise<boolean> {
  const res = await c.query<{ parent: string | null }>(SELECT_TASK_PARENT, [taskId]);
  const parent = res.rows[0]?.parent ?? null;
  return parent !== null && (await roomIdOf(c, parent)) !== undefined;
}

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

export function delegatedFromRoomTooDeep(parentInRoom: boolean): boolean {
  return parentInRoom && DELEGATED_FROM_ROOM_DEPTH + 1 > MAX_ROOM_DELEGATION_DEPTH;
}

export function isOtherMember(
  room: RoomInfo,
  senderId: string,
  recipientId: string | undefined,
): recipientId is string {
  if (recipientId === undefined || recipientId === senderId) return false;
  return room.members.some((m) => m.agentId === recipientId);
}

interface DelegatingTurn {
  userId: string;
  agentId: string;
  taskId: string | undefined;
  room: RoomInfo | undefined;
  canDelegateTo: string[] | undefined;
}

async function placeOf(
  deps: Pick<RoutingDeps, 'pool'>,
  turn: DelegatingTurn,
): Promise<RoomDelegationFacts> {
  if (turn.taskId === undefined) return { room: turn.room, parentInRoom: false };
  return roomDelegationFacts(deps, turn.userId, turn.taskId);
}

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
