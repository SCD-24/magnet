import type { Agent } from '../api';
import {
  CANCELLED_TEXT,
  failureCopy,
  STILL_WORKING_TEXT,
  thinkingLabel,
  WAITING_TEXT,
} from './failureCopy';
import { RESUME_COPY, isPauseReason, type PendingView, type Turn } from './chatState';
import { formatHandle } from './handle';
import { NO_TARGET_TEXT, noteBody } from './noteBody';
import type { AgentPlaceholder } from './RoomPlaceholders';

function nameOfAgent(id: string | undefined, agents: Agent[]): string {
  const agent = agents.find((candidate) => candidate.id === id);
  return agent ? formatHandle(agent.handle) : 'Agent';
}

function nameOf(item: AgentPlaceholder): string {
  return formatHandle(item.agent.handle);
}

function roomStatus(items: AgentPlaceholder[]): string {
  const stalled = items.find((item) => item.phase === 'stalled');
  if (stalled) return failureCopy('stalled', nameOf(stalled)).message;
  const still = items.find((item) => item.phase === 'still');
  if (still) return `${nameOf(still)}: ${STILL_WORKING_TEXT}`;
  if (items.some((item) => item.phase === 'waiting')) return WAITING_TEXT;
  const names = items.map(nameOf);
  if (names.length === 1) return thinkingLabel(names[0]);
  return names.length > 1 ? `${names.join(', ')} are thinking…` : '';
}

/** A pause note's announcement: its text, or 'Room resumed.' once resumed. */
function pauseLine(note: Turn, agents: Agent[]): string {
  return note.resumed ? RESUME_COPY.announced : noteBody(note, agents);
}

function roomLast(turns: Turn[], agents: Agent[]): string {
  const last = turns[turns.length - 1];
  if (last?.role === 'note' && isPauseReason(last.reason)) return pauseLine(last, agents);
  if (last?.role === 'agent') return `${nameOfAgent(last.agentId, agents)} replied.`;
  if (last?.role === 'failure') {
    return failureCopy(last.code ?? 'unknown', nameOfAgent(last.agentId, agents)).message;
  }
  if (last?.role === 'note' && last.text === CANCELLED_TEXT) return CANCELLED_TEXT;
  if (last?.roomEvent === 'room.no_target') return NO_TARGET_TEXT;
  return '';
}

/**
 * A room's announcement: the latest reply (announced as it posts) followed by the state of the
 * agents still working, the one needing attention first. Never one sentence for the whole room.
 */
export function roomAnnouncement(
  turns: Turn[],
  agents: Agent[],
  items: AgentPlaceholder[],
): string {
  return [roomLast(turns, agents), roomStatus(items)].filter(Boolean).join(' ');
}

/** What a thread's live region announces from. */
export interface AnnouncementView {
  turns: Turn[];
  agents: Agent[];
  /** Agent whose reply is streaming. */
  streaming?: Pick<Agent, 'handle'>;
  pending?: PendingView;
  /** Agent the conversation is with (none in a room). */
  replyAgent?: Pick<Agent, 'handle'>;
  /** A room's placeholders; set means the thread is a room. */
  agentPending?: AgentPlaceholder[];
}

/**
 * The sentence a screen reader hears for the thread's latest transition, or ''.
 * @param view - the thread's turns, agents and pending state.
 */
export function threadAnnouncement(view: AnnouncementView): string {
  const { streaming, pending, turns, replyAgent, agentPending } = view;
  if (agentPending) return roomAnnouncement(turns, view.agents, agentPending);
  const handle = (streaming ?? replyAgent)?.handle;
  const name = handle ? formatHandle(handle) : 'The agent';
  const last = turns[turns.length - 1];
  if (last?.role === 'note' && isPauseReason(last.reason)) return pauseLine(last, view.agents);
  if (streaming && pending) {
    if (pending.phase === 'waiting') return WAITING_TEXT;
    if (pending.phase === 'still') return STILL_WORKING_TEXT;
    if (pending.phase === 'stalled') return failureCopy('stalled', name).message;
    return thinkingLabel(name);
  }
  if (last?.role === 'failure') return failureCopy(last.code ?? 'unknown', name).message;
  if (last?.role === 'note' && last.text === CANCELLED_TEXT) return CANCELLED_TEXT;
  if (last?.roomEvent === 'room.no_target') return NO_TARGET_TEXT;
  return '';
}
