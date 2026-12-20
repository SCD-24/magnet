import { loadRoom } from './room-routing.js';
import { orSkip } from './routing.js';
import type { EventRow, RoutingDeps } from './routing.js';

export type StaleCheck = 'room_gone' | 'room_archived' | 'not_member' | 'agent_gone';

export async function staleCheckOf(
  deps: RoutingDeps,
  row: EventRow,
  reply: { threadId: string },
  recipientAgentId: string,
): Promise<StaleCheck | undefined> {
  const room = await loadRoom(deps, row.user_id, reply.threadId);
  if (room === undefined) return 'room_gone';
  if (room.archived) return 'room_archived';
  if (!room.members.some((m) => m.agentId === recipientAgentId)) return 'not_member';
  const agent = { userId: row.user_id, agentId: recipientAgentId };
  if ((await orSkip(deps.agents.getAgent(agent))) === undefined) return 'agent_gone';
  return undefined;
}

export async function heldWakeStale(
  deps: RoutingDeps,
  row: EventRow,
  reply: { threadId: string },
  recipientAgentId: string,
): Promise<boolean> {
  const check = await staleCheckOf(deps, row, reply, recipientAgentId);
  if (check === undefined) return false;
  const what = { event: 'room.held_wake_stale', eventId: row.id, recipientAgentId, check };
  deps.logger.warn(what, 'approved wake no longer applies');
  return true;
}
