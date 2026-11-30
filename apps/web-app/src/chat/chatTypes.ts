import type { AliveStatus } from '@magnet/runtime-contracts';
import type { ToolTarget } from '@magnet/runtime-contracts';
import type { AttachmentRef, ThreadItem } from '../api';
import type { MessageKind } from './actionVerb';
import type { BlockedExtras } from './blockedEvents';
import type { WorkItemNoteExtras } from './workItemNote';
import type { FailureCode } from './failureCopy';
import type { StopAction, StopPhase } from './stopState';

export type { DropReason, GuardReason } from './dropNoteCopy';
export {
  DEFAULT_HOP_LIMIT,
  DEFAULT_WAKE_LIMIT,
  pauseLimit,
  waitingPhrase,
  pauseNoteText,
  DROP_NOTE_TEXT,
  isDropReason,
  isGuardReason,
  guardNoteText,
  isPauseReason,
  dropNoteText,
  RESUME_COPY,
  DROP_NOTE_FALLBACK,
} from './dropNoteCopy';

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
  /** A side question (/btw), its answer or its failure card: apart from the thread. */
  side?: boolean;
  /** A message of the thread this one was forked from, shown muted above the fork's own. */
  inherited?: boolean;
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
