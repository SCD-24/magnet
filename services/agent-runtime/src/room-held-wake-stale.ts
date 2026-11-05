import { loadRoom } from './room-routing.js';
import { orSkip } from './routing.js';
import type { EventRow, RoutingDeps } from './routing.js';

/** Why an approved held wake no longer applies; undefined while it still does. */
export type StaleCheck = 'room_gone' | 'room_archived' | 'not_member' | 'agent_gone';

/**
 * Whether the room and the recipient a held wake was for still stand: approvals can wait a day,
 * and the room may since have been deleted or archived, or the member removed or deleted. The
 * checks match a live reply's routing (loadRoom, then membership as resolveReplyTargets reads it)
 * and an agent message's delivery (the registry's getAgent, NotFound meaning gone).
 */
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

/** Whether a held wake is stale (logged): then nobody is woken and the Guard is not asked. */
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
