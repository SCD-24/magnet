import type { AGENT_MESSAGE_DROP_REASONS, AliveStatus } from '@magnet/runtime-contracts';
import type { ToolTarget } from '@magnet/runtime-contracts';
import type { AttachmentRef, ThreadItem } from '../api';
import type { MessageKind } from './actionVerb';
import type { BlockedExtras } from './blockedEvents';
import type { WorkItemNoteExtras } from './workItemNote';
import type { FailureCode } from './failureCopy';
import type { StopAction, StopPhase } from './stopState';

/** Why the loop guard refused or dropped an agent message (the contract's AGENT_MESSAGE_DROP_REASONS). */
export type DropReason = (typeof AGENT_MESSAGE_DROP_REASONS)[number];

/** The reasons where the Policy Guard stopped a wake (held, blocked, or could not be asked). */
export type GuardReason = 'taint_held' | 'guard_denied' | 'guard_unavailable';

/** Limits the platform enforces by default; the copy names them when the event carries no limit. */
export const DEFAULT_HOP_LIMIT = 3;
export const DEFAULT_WAKE_LIMIT = 10;

/**
 * The limit a pause note names: the event's limit when it is a positive integer, else the
 * reason's default (a note never says "after 0").
 * @param reason - hop_limit or wake_limit.
 * @param limit - the event's limit, when it carries one.
 */
export function pauseLimit(reason: 'hop_limit' | 'wake_limit', limit?: number): number {
  if (limit !== undefined && Number.isInteger(limit) && limit > 0) return limit;
  return reason === 'hop_limit' ? DEFAULT_HOP_LIMIT : DEFAULT_WAKE_LIMIT;
}

/**
 * Who is waiting after a pause: named handles, or a count when a name is unknown.
 * @param handles - formatted handles of the held agents.
 * @param unknown - how many held agents could not be named; when above 0 the count form is used.
 */
export function waitingPhrase(handles: string[], unknown = 0): string {
  if (unknown > 0) {
    return unknown === 1 ? '1 agent is waiting.' : `${String(unknown)} agents are waiting.`;
  }
  if (handles.length === 1) return `${handles[0] ?? ''} is waiting.`;
  const last = handles[handles.length - 1] ?? '';
  return `${handles.slice(0, -1).join(', ')} and ${last} are waiting.`;
}

/**
 * Copy of a pause note.
 * @param reason - why the room paused: agent-to-agent replies (hop_limit) or agent turns (wake_limit).
 * @param limit - the limit after which the room paused; when not a positive integer the reason's default is used.
 * @param waiting - optional "who is waiting" sentence.
 */
export function pauseNoteText(
  reason: 'hop_limit' | 'wake_limit',
  limit: number,
  waiting?: string,
): string {
  const n = String(pauseLimit(reason, limit));
  const who = waiting ? ` ${waiting}` : '';
  const first =
    reason === 'wake_limit'
      ? `Paused after ${n} agent turns so they don't loop.`
      : `Paused after ${n} agent-to-agent replies so they don't loop.`;
  return `${first}${who} Reply to continue.`;
}

/** Retry hint closing the guard_unavailable notes. */
const GUARD_UNAVAILABLE_HINT = 'Mention them again to retry.';

/** Copy of the note each drop reason shows in the sender's thread (default limits). */
export const DROP_NOTE_TEXT: Record<DropReason, string> = {
  hop_limit: pauseNoteText('hop_limit', DEFAULT_HOP_LIMIT),
  wake_limit: pauseNoteText('wake_limit', DEFAULT_WAKE_LIMIT),
  fanout_limit: 'Stopped: this task sent too many messages',
  rate_limit: 'Stopped: hourly agent message limit reached',
  taint_held: 'A message to another agent was held because it was based on web content.',
  guard_denied: 'A message to another agent was blocked by policy.',
  guard_unavailable: `A message to another agent was not delivered because the policy check was unavailable. ${GUARD_UNAVAILABLE_HINT}`,
  no_active_version: 'An agent was not woken because it has no active version.',
  wake_coalesced:
    'An agent was not woken because it is still working on an earlier wake for the same work item.',
};

/** True when the string is a reason the platform records (mirrors AGENT_MESSAGE_DROP_REASONS). */
export function isDropReason(reason: string): reason is DropReason {
  return Object.hasOwn(DROP_NOTE_TEXT, reason);
}

/** The reasons where the Policy Guard stopped a wake; their note names both agents. */
export function isGuardReason(reason: string | undefined): reason is GuardReason {
  return reason === 'taint_held' || reason === 'guard_denied' || reason === 'guard_unavailable';
}

/**
 * Copy of a guard note naming the agents, e.g. "@a's message to @b was held because it was based
 * on web content." The wake that was stopped needs no reply, so it is a plain note.
 * @param reason - taint_held, guard_denied or guard_unavailable.
 * @param sender - handle of the agent whose message was stopped.
 * @param recipient - handle of the agent that was not woken.
 */
export function guardNoteText(reason: GuardReason, sender: string, recipient: string): string {
  const what = `${sender}'s message to ${recipient}`;
  if (reason === 'taint_held') return `${what} was held because it was based on web content.`;
  if (reason === 'guard_unavailable') {
    return `${what} was not delivered because the policy check was unavailable. ${GUARD_UNAVAILABLE_HINT}`;
  }
  return `${what} was blocked by policy.`;
}

/** The two reasons that pause a conversation until the user replies; their note is announced. */
export function isPauseReason(reason: string | undefined): boolean {
  return reason === 'hop_limit' || reason === 'wake_limit';
}

/**
 * Copy of the note for a drop reason.
 * @param reason - the event's reason.
 * @param limit - the event's limit, when it carries one (names N in the pause notes).
 */
export function dropNoteText(reason: DropReason, limit?: number): string {
  if (reason === 'hop_limit' || reason === 'wake_limit') {
    return pauseNoteText(reason, pauseLimit(reason, limit));
  }
  return DROP_NOTE_TEXT[reason];
}

/** Copy of the Continue control under a room's hop_limit pause note. */
export const RESUME_COPY = {
  continue: 'Continue',
  resumed: 'Resumed',
  announced: 'Room resumed.',
  failed: "Couldn't continue. Try again.",
  /** Line naming one held agent that left the room, e.g. "@a left the room and was skipped." */
  skipped: (handle: string): string => `${handle} left the room and was skipped.`,
  /** Name of a skipped agent this client does not know. */
  unknownAgent: 'An agent',
} as const;

/** Copy of the note for a drop reason this client does not know. */
export const DROP_NOTE_FALLBACK = 'Stopped: a message to another agent was not delivered';

/** Id of the pending row once it has stalled; Retry on it resends the latest user message. */
export const STALLED_ID = 'stalled';

/** Reason of the 'note' turn shown after the user cancels a pending turn. */
export const CANCELLED_REASON = 'cancelled';

/** How far a pending turn has got without news: thinking, then still working, then stalled; 'queued' while the server says the task waits behind an earlier task of its agent. */
export type PendingPhase = 'thinking' | 'still' | 'stalled' | 'queued';

/** What the thread shows in place of an endless typing indicator while a turn is pending. */
export interface PendingView {
  /** 'waiting' (approval) and 'question' are open: the timers pause, nothing is stalled. 'queued-question': held behind a question. */
  phase: PendingPhase | 'waiting' | 'question' | 'queued-question' | 'paused';
  /** 'paused': ISO time the user took over the agent's desktop (the task waits for them). */
  pausedSince?: string;
  /** Retries already made of the message this turn answers (for the 'Still failing' line). */
  retryCount: number;
  /** Tools of the pending tasks, in start order; absent when none has started. */
  tools?: ToolProgressItem[];
  /** Set while the user's Stop waits for the server to cancel a pending task. */
  stop?: StopPhase;
  /** What the client knows of the task being run, for the 'Ask for status' snapshot. */
  facts?: TaskFacts;
  /** The task 'Ask for status' reads from the server: the oldest pending one, or the newest while queued. */
  askTaskId?: string;
  /** Live step status (retrying or slow model call) of the task shown; absent when it has none. */
  status?: AliveStatus;
}

/** Event times and tool lines of one pending task: all a status snapshot is built from. */
export interface TaskFacts {
  /** ISO time of the task's task.created event. */
  startedAt?: string;
  /** ISO time of the task's latest event. */
  lastAt?: string;
  /** Live step status (retrying or slow model call) of the task, when its last alive frame had one. */
  status?: AliveStatus;
  tools: ToolProgressItem[];
}

/**
 * Where one tool call of a pending task stands: running (or waiting for the user's approval) until
 * its tool.outcome makes it done, failed, denied, expired, stopped (cancelled before it ran) or
 * paused (not run because the user held the desktop).
 */
export type ToolState =
  'running' | 'waiting' | 'done' | 'failed' | 'denied' | 'expired' | 'stopped' | 'paused';

/** One live tool line under the pending reply (tool.started, then its tool.outcome). */
export interface ToolProgressItem {
  /** Guard request id the start and the outcome share. */
  requestId: string;
  /** Human-readable noun label, e.g. 'Command'. */
  label: string;
  state: ToolState;
  /** ISO time of the tool.started event, while the line is running or waiting. */
  startedAt?: string;
  /** What the call acts on, from the tool.started payload; absent when it carried none or a malformed one. */
  target?: ToolTarget;
}

/** A thumbs verdict on a finished task. */
export type TaskVerdict = 'up' | 'down';

/** One lesson the Brain served to a task (brain.lesson_served). */
export interface LessonUse {
  lessonId: string;
  /** Id of this serving; the same serving replayed shows once. */
  servedId: string;
  title: string;
  workedCount: number;
}

/** What events of a task add to its reply turn, kept until that turn exists. */
export interface TaskExtras extends BlockedExtras {
  lessons?: LessonUse[];
  verdict?: TaskVerdict;
  /** Set once the task completed; a failed task never sets it. */
  finished?: boolean;
}

/** A delivered post's routine; 'View run' opens runThreadId at the run's reply replyEventId. */
export type RoutineLink = Record<'id' | 'name' | 'runThreadId' | 'replyEventId', string>;

/** One rendered turn of the thread. */
export interface Turn extends BlockedExtras, WorkItemNoteExtras {
  id: string;
  /**
   * 'error': why a send failed. 'failure': a failed task (code, task id and time; the backend's raw
   * text only as `failureMessage`, under Details). 'agent-message': agent-to-agent, untrusted plain
   * text. 'note': a muted line for a message refused or dropped, or a turn the user stopped.
   */
  role: 'user' | 'agent' | 'error' | 'failure' | 'agent-message' | 'note';
  /** 'failure' turns: why the task failed. */
  code?: FailureCode;
  /** 'failure' and 'agent' turns: the task that failed, or that wrote the reply (feedback is about it). */
  taskId?: string;
  /** 'failure' turns: HTTP status the model provider answered with (a number, shown under Details). */
  upstreamStatus?: number | undefined;
  /** 'failure' turns: the message the platform recorded (untrusted; render as plain text under Details only). */
  failureMessage?: string | undefined;
  /** 'failure' turns: the user turn whose message failed. */
  userTurnId?: string;
  /** 'failure' turns: id of the event the card was made from, when it has no task (shown under Details). */
  eventId?: string;
  /** 'failure' turns: how often that message was already retried. */
  retryCount?: number;
  text: string;
  /** 'agent' turns: agent.reply's origin. Untrusted, unchecked display data. */
  origin?: unknown;
  agentId?: string;
  /** Sender of an 'agent-message' turn. */
  senderAgentId?: string;
  /** Recipient of an 'agent-message' turn. */
  recipientAgentId?: string;
  /** Hop count of an 'agent-message' turn. */
  hop?: number;
  /**
   * Correlation id shared by every message of one delegation chain ('agent-message' turns), and
   * the chain a pause note paused (the resume call names it).
   */
  correlationId?: string;
  /** Thread the 'agent-message' turn belongs to. */
  threadId?: string;
  /** On an 'agent-message' turn, the thread the sender's task ran in; absent when unknown. */
  senderThreadId?: string;
  /** How an 'agent-message' turn reads: delegation, result, reply, handoff (room) or message. */
  kind?: MessageKind;
  /** Id of the message an 'agent-message' turn answers; absent if none. */
  inReplyTo?: string;
  /** 'agent' turns: lessons the Brain served to the task. */
  lessons?: LessonUse[];
  /** 'agent' turns: the user's verdict on the task. */
  verdict?: TaskVerdict;
  /** 'agent' turns: the task completed; the thumbs show only then. */
  finished?: boolean;
  /** 'agent' turns: set on a routine's delivered post (via routine_delivery). */
  routine?: RoutineLink;
  /** ISO time the agent replied, taken from the reply event when it carries one. */
  at?: string;
  /** 'user' turns: the files sent with the message; absent when there are none. */
  attachments?: AttachmentRef[];
  /** 'user' turns: true once the turn's message.received event was applied (sent or loaded). */
  confirmed?: boolean;
  /** Reason of a 'note' turn, as the agent.message.dropped event carries it. */
  reason?: string;
  /** Room 'note' turns: the event type, which selects the wording. */
  roomEvent?: 'room.wake_capped' | 'room.mention_ignored' | 'room.no_target' | 'room.lead_changed';
  /** room.wake_capped notes: members addressed but not woken; pause notes: agents held. */
  droppedAgentIds?: string[];
  /** room.wake_capped notes: how many members one message may wake; pause notes: the limit named. */
  limit?: number;
  /** room.mention_ignored notes: the mentioned handle that is not a member. */
  handle?: string;
  /** room.lead_changed notes: the promoted lead, null when the room has none. */
  leadAgentId?: string | null;
  /** hop_limit pause notes: true once the pause was resumed (Continue, or room.pause_resumed). */
  resumed?: boolean;
  /** Resumed pause notes: held agents that had left the room and were not woken. */
  skippedAgentIds?: string[];
}

export {
  resendArgs,
  previousUser,
  votableTask,
  isAttachmentOnly,
  attachmentLabel,
} from './turnHelpers';

/** State of one conversation. */
export interface ChatState {
  turns: Turn[];
  /** Task ids of this thread that have been created and not yet finished. */
  pending: string[];
  /** Count of sends still awaiting their task.created. */
  awaiting: number;
  /** Derived: pending is non-empty or a send awaits its task. */
  working: boolean;
  /** Ids of every task created in this thread, finished or not. */
  tasks: string[];
  /** Ids of every event already applied. */
  seen: string[];
  /** Finished tasks (value: failure code or null), kept for events arriving out of order. */
  closed: Record<string, FailureCode | null>;
  /** Where the pending turn stands; only meaningful while working. */
  phase: PendingPhase;
  /** Bumped by every event of this thread (and by resets); timers restart when it changes. */
  activity: number;
  /** Retries of each user message, by user turn id. */
  retries: Record<string, number>;
  /** Sends cancelled before their task.created arrived; those tasks are ignored. */
  abandoned: number;
  /** Owner agent of each task created in this thread, by task id (task.created ownerAgentId). */
  owners: Record<string, string>;
  /** Correlation id of each task created with one (task.created correlationId), by task id. */
  correlations: Record<string, string>;
  /** Where each pending task stands, by task id: every woken agent of a room has its own clock. */
  taskPhase: Record<string, PendingPhase>;
  /** Bumped by every event of a pending task; that task's timer restarts when it changes. */
  taskActivity: Record<string, number>;
  /** Event times of each pending task, by task id (for the status snapshot); dropped with its clock. */
  taskTimes?: Record<string, { startedAt?: string; lastAt?: string }>;
  /** Live step status of each pending task, by task id: set by an alive frame that carries one, dropped by the next plain frame, event or the task's end. */
  taskStatus?: Record<string, AliveStatus>;
  /** Lessons and verdict of each task, by task id; they may arrive before the reply turn. */
  extras?: Record<string, TaskExtras>;
  /** Live tool lines of each pending task, by task id; never persisted, dropped when it ends. */
  toolProgress?: Record<string, ToolProgressItem[]>;
  /** Approval marks of each pending task's request ids (asked before its start, or decided); dropped with the task's tool lines. */
  toolApprovals?: Record<string, Record<string, 'asked' | 'decided'>>;
  /** By task id: present once the task has sub-agents, changed when their list may have changed. */
  subAgents?: Record<string, number>;
  /** Pending tasks the user asked to stop, by task id, until their task.cancelled (or end). */
  stopping?: Record<string, StopPhase>;
  /** Desktop control by agent id: ISO time the user took over (while held), of the last hand-back. */
  controlHolds?: Record<string, { since?: string; backAt?: string }>;
}

/** Actions accepted by chatReducer. */
export type ChatAction =
  | {
      type: 'sent';
      turn: Turn;
      /** Rooms: no task is certain to start, so do not show 'working'. */ quiet?: boolean;
    }
  | { type: 'sendFailed'; message: string }
  /** Timer fired: the pending turn moved on to this phase. */
  | { type: 'phase'; phase: Exclude<PendingPhase, 'thinking'> }
  /** Restart the pending clock (the send returned, or the approval wait ended). */
  | { type: 'touch' }
  /** One pending task's timer fired: it moved on to this phase. */
  | { type: 'taskPhase'; taskId: string; phase: Exclude<PendingPhase, 'thinking'> }
  /** Retry of a failed (or stalled) turn: same user message, new attempt. */
  | { type: 'retried'; id: string; quiet?: boolean }
  /** The retry could not be sent: put the failure card back. */
  | { type: 'retryFailed'; turn?: Turn; quiet?: boolean; message: string }
  | { type: 'event'; event: ThreadItem; threadId: string }
  /** The server says this task is still running: restarts its clock, adds nothing else. */
  | { type: 'alive'; taskId: string; queued?: boolean; status?: AliveStatus }
  | StopAction;

/** Empty conversation. */
export const initialChatState: ChatState = {
  turns: [],
  pending: [],
  awaiting: 0,
  working: false,
  tasks: [],
  seen: [],
  closed: {},
  phase: 'thinking',
  activity: 0,
  retries: {},
  abandoned: 0,
  owners: {},
  correlations: {},
  taskPhase: {},
  taskActivity: {},
};
