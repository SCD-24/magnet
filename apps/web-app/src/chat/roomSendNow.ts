import {
  DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE,
  extractMentions,
  pickRoomTargets,
  roomAddressing,
} from '@magnet/api-contract';
import type { Agent } from '../api';
import type { RoomDetail } from '../roomsApi';
import type { ChatState } from './chatTypes';
import type { ComposerProps } from './Composer';
import type { StopActions } from './useStop';

const bare = (handle: string): string => handle.replace(/^@/, '').toLowerCase();

/**
 * The members a message posted to the room now would wake, by the server's rule. A paused room
 * holds every wake. A server that overrides the wake cap or follows a renamed agent's old handle
 * can differ.
 * @param text - the message text.
 * @param room - the room and its members.
 * @param agents - the active agents, which handles resolve against.
 * @returns the woken member agent ids.
 */
export function roomWakeTargets(text: string, room: RoomDetail, agents: Agent[]): string[] {
  if (room.active_pause) return [];
  const addressing = roomAddressing({ mentions: extractMentions(text.trim()) });
  const mentions = addressing.handles.map((handle) => {
    const agent = agents.find((candidate) => bare(candidate.handle) === handle);
    return agent ? { handle, agentId: agent.id } : { handle };
  });
  const target = {
    leadAgentId: room.lead_agent_id,
    archived: room.archived_at !== null,
    members: room.members.map((m) => ({ agentId: m.agent_id, wake: m.wake })),
  };
  return pickRoomTargets(target, addressing, mentions, DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE).targets;
}

/**
 * The pending tasks of the given agents; a task whose owner is unknown is left running.
 * @param state - the conversation state.
 * @param agentIds - the agents.
 * @returns their pending task ids.
 */
export function targetedTaskIds(state: ChatState, agentIds: string[]): string[] {
  return state.pending.filter((id) => agentIds.includes(state.owners[id] ?? ''));
}

/**
 * The room composer's Send now: offered while a member the draft wakes has a pending task; it
 * stops only those members' tasks, then posts.
 * @param chat - the room's conversation.
 * @param room - the room and its members.
 * @param agents - the active agents.
 * @returns the composer props; none while nothing is pending.
 */
export function roomSendNow(
  chat: { state: ChatState; sendNow: StopActions['sendNow'] },
  room: RoomDetail,
  agents: Agent[],
): Pick<ComposerProps, 'onSendNow' | 'sendNowFor'> {
  if (chat.state.pending.length === 0) return {};
  const pick = (text: string) => (state: ChatState) =>
    targetedTaskIds(state, roomWakeTargets(text, room, agents));
  return {
    sendNowFor: (text) => pick(text)(chat.state).length > 0,
    onSendNow: (text, attachments) => chat.sendNow(text, attachments, pick(text)),
  };
}
