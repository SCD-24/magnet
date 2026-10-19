import type { Agent } from '../api';
import { guardNoteText, isGuardReason, type Turn } from './chatState';
import { formatHandle } from './handle';

export const NO_TARGET_TEXT =
  'No one was woken. Name a member by handle, address @everyone, or set a lead.';

function roomNoteText(turn: Turn, agents: Agent[]): string {
  if (turn.roomEvent === 'room.mention_ignored') {
    return `${formatHandle(turn.handle ?? 'agent')} is not in this room, so it was not woken.`;
  }
  if (turn.roomEvent === 'room.no_target') {
    return NO_TARGET_TEXT;
  }
  const names = (turn.droppedAgentIds ?? []).map((id) => {
    const agent = agents.find((candidate) => candidate.id === id);
    return agent ? formatHandle(agent.handle) : 'another agent';
  });
  const limit = turn.limit === undefined ? 'a few' : String(turn.limit);
  return `Only ${limit} agents are woken per message. Not woken: ${names.join(', ')}.`;
}

function agentHandle(id: string, agents: Agent[]): string {
  const agent = agents.find((candidate) => candidate.id === id);
  return agent ? formatHandle(agent.handle) : 'An agent';
}

/**
 * The text of a note row. Guard notes name both agents ("@a's message to @b was held ...");
 * room notes are built from the event; others use the stored copy.
 * @param turn - the note turn.
 * @param agents - the known agents, to resolve handles.
 */
export function noteBody(turn: Turn, agents: Agent[]): string {
  if (turn.roomEvent) return roomNoteText(turn, agents);
  if (isGuardReason(turn.reason) && turn.senderAgentId && turn.recipientAgentId) {
    const recipient = agentHandle(turn.recipientAgentId, agents);
    return guardNoteText(turn.reason, agentHandle(turn.senderAgentId, agents), recipient);
  }
  return turn.text;
}
