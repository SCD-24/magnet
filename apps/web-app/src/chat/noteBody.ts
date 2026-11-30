import type { Agent } from '../api';
import {
  guardNoteText,
  isGuardReason,
  isPauseReason,
  pauseLimit,
  pauseNoteText,
  waitingPhrase,
  type Turn,
} from './chatState';
import { USER_PAUSE_REASON } from './droppedNotes';
import { formatHandle } from './handle';
import {
  namesBothAgents,
  noActiveVersionNoteText,
  recipientOptedOutNoteText,
  wakeCoalescedNoteText,
  workItemGuardNoteText,
} from './workItemNote';

export const NO_TARGET_TEXT =
  'No one was woken. Name a member by handle, address @everyone, or set a lead.';
export const NO_LEAD_TEXT = 'The room has no lead';

/** The lead note: the promoted lead's handle, or that the room has none. */
function leadNoteText(turn: Turn, agents: Agent[]): string {
  if (!turn.leadAgentId) return NO_LEAD_TEXT;
  return `${agentHandle(turn.leadAgentId, agents)} is now the lead`;
}

function roomNoteText(turn: Turn, agents: Agent[]): string {
  if (turn.roomEvent === 'room.lead_changed') return leadNoteText(turn, agents);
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

/** Who a pause holds: their handles, or a count when one is unknown; undefined for nobody. */
function heldPhrase(turn: Turn, agents: Agent[]): string | undefined {
  const held = turn.droppedAgentIds ?? [];
  if (held.length === 0) return undefined;
  const found = held.flatMap((id) => agents.filter((candidate) => candidate.id === id));
  return found.length === held.length
    ? waitingPhrase(found.map((a) => formatHandle(a.handle)))
    : waitingPhrase([], held.length);
}

function pauseText(turn: Turn, agents: Agent[]): string {
  const phrase = heldPhrase(turn, agents);
  if (phrase === undefined) return turn.text;
  if (turn.reason === USER_PAUSE_REASON) return `${turn.text} ${phrase}`;
  const reason = turn.reason === 'wake_limit' ? 'wake_limit' : 'hop_limit';
  return pauseNoteText(reason, pauseLimit(reason, turn.limit), phrase);
}

/**
 * The text of a note row. Guard notes name both agents ("@a's message to @b was held ...");
 * room notes are built from the event; others use the stored copy.
 * @param turn - the note turn.
 * @param agents - the known agents, to resolve handles.
 */
export function noteBody(turn: Turn, agents: Agent[]): string {
  if (turn.roomEvent) return roomNoteText(turn, agents);
  if (isPauseReason(turn.reason) || turn.reason === USER_PAUSE_REASON) {
    return pauseText(turn, agents);
  }
  if (namesBothAgents(turn.reason) && turn.senderAgentId && turn.recipientAgentId) {
    const recipient = agentHandle(turn.recipientAgentId, agents);
    const sender = agentHandle(turn.senderAgentId, agents);
    if (turn.reason === 'no_active_version') return noActiveVersionNoteText(sender, recipient);
    if (turn.reason === 'wake_coalesced') return wakeCoalescedNoteText(sender, recipient);
    if (turn.reason === 'recipient_opted_out') return recipientOptedOutNoteText(sender, recipient);
    if (!isGuardReason(turn.reason)) return turn.text;
    if (turn.workItemId !== undefined) return workItemGuardNoteText(turn.reason, sender, recipient);
    return guardNoteText(turn.reason, sender, recipient);
  }
  return turn.text;
}
