import type { Agent } from '../api';
import {
  CANCELLED_TEXT,
  failureAnnouncement,
  failureCopy,
  pausedText,
  QUEUED_TEXT,
  QUESTION_WAIT_TEXT,
  queuedBehindQuestionText,
  statusAnnouncement,
  STILL_WORKING_TEXT,
  thinkingLabel,
  WAITING_TEXT,
} from './failureCopy';
import { RESUME_COPY, type PendingView, type Turn } from './chatState';
import { isRestartReason } from './computerRestartNote';
import { isPauseNote } from './droppedNotes';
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

/** One agent's pending tasks, grouped in first-seen order. */
interface AgentTasks {
  agent: AgentPlaceholder['agent'];
  phases: AgentPlaceholder['phase'][];
}

function tasksByAgent(items: AgentPlaceholder[]): AgentTasks[] {
  const groups = new Map<string, AgentTasks>();
  for (const item of items) {
    const group = groups.get(item.agent.id) ?? { agent: item.agent, phases: [] };
    group.phases.push(item.phase);
    groups.set(item.agent.id, group);
  }
  return [...groups.values()];
}

/** Names the agent when every held message waits on the same agent's question. */
function heldText(held: AgentPlaceholder[]): string {
  const names = new Set(held.map(nameOf));
  return names.size === 1 ? queuedBehindQuestionText([...names][0] ?? '') : QUEUED_TEXT;
}

function roomStatus(items: AgentPlaceholder[]): string {
  const stalled = items.find((item) => item.phase === 'stalled');
  if (stalled) return failureCopy('stalled', nameOf(stalled)).message;
  const paused = items.find((item) => item.phase === 'paused');
  const waiting = items.some((item) => item.phase === 'waiting');
  if (paused?.pausedSince !== undefined && !waiting) return pausedText(paused.pausedSince);
  const agents = tasksByAgent(items);
  const still = agents.find((group) => group.phases.every((phase) => phase === 'still'));
  if (still) return `${formatHandle(still.agent.handle)}: ${STILL_WORKING_TEXT}`;
  if (items.some((item) => item.phase === 'waiting')) return WAITING_TEXT;
  if (items.some((item) => item.phase === 'question')) return QUESTION_WAIT_TEXT;
  const held = items.filter((item) => item.phase === 'queued-question');
  if (held.length > 0 && held.length === items.length) return heldText(held);
  if (items.length > 0 && items.every((item) => item.phase === 'queued')) return QUEUED_TEXT;
  const names = agents.map((group) => formatHandle(group.agent.handle));
  if (names.length === 1) return thinkingLabel(names[0]);
  return names.length > 1 ? `${names.join(', ')} are thinking…` : '';
}

/** A pause note's announcement: its text, or 'Room resumed.' once resumed. */
function pauseLine(note: Turn, agents: Agent[]): string {
  return note.resumed ? RESUME_COPY.announced : noteBody(note, agents);
}

function roomLast(turns: Turn[], agents: Agent[]): string {
  const last = turns[turns.length - 1];
  if (isPauseNote(last)) return pauseLine(last, agents);
  if (last?.role === 'agent') return `${nameOfAgent(last.agentId, agents)} replied.`;
  if (last?.role === 'failure') {
    return failureAnnouncement(last.code ?? 'unknown', nameOfAgent(last.agentId, agents), {
      message: last.failureMessage,
      upstreamStatus: last.upstreamStatus,
    });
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

/** What a screen reader hears for a pending 1:1 turn, by phase and live step status. */
function pendingLine(pending: PendingView, name: string): string {
  if (pending.phase === 'waiting') return WAITING_TEXT;
  if (pending.phase === 'paused' && pending.pausedSince !== undefined) {
    return pausedText(pending.pausedSince);
  }
  if (pending.phase === 'question') return QUESTION_WAIT_TEXT;
  if (pending.phase === 'queued-question') return queuedBehindQuestionText(name);
  if (pending.phase === 'queued') return QUEUED_TEXT;
  if (pending.status) return statusAnnouncement(pending.status);
  if (pending.phase === 'still') return STILL_WORKING_TEXT;
  if (pending.phase === 'stalled') return failureCopy('stalled', name).message;
  return thinkingLabel(name);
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
  if (isPauseNote(last)) return pauseLine(last, view.agents);
  if (streaming && pending) return pendingLine(pending, name);
  if (last?.role === 'failure') {
    const facts = { message: last.failureMessage, upstreamStatus: last.upstreamStatus };
    return failureAnnouncement(last.code ?? 'unknown', name, facts);
  }
  if (last?.role === 'note' && last.text === CANCELLED_TEXT) return CANCELLED_TEXT;
  if (last?.role === 'note' && isRestartReason(last.reason)) return last.text;
  if (last?.roomEvent === 'room.no_target') return NO_TARGET_TEXT;
  return '';
}

/** Announced when archiving or unarchiving a room fails with no fresher room to show. */
export function archiveFailureText(archived: boolean): string {
  return `Could not ${archived ? 'unarchive' : 'archive'} the room. Try again.`;
}

/** Announced when the room changed elsewhere; the list now shows its current state. */
export const ARCHIVE_CONFLICT_TEXT = 'The room changed elsewhere and was refreshed. Try again.';
