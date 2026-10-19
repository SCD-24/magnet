import type { ThreadItem } from '../api';
import type { MessageKind } from './actionVerb';
import type { FailureCode } from './failureCopy';

/** Why the loop guard refused or dropped an agent message (mirrors AGENT_MESSAGE_DROP_REASONS). */
export type DropReason = 'hop_limit' | 'wake_limit' | 'fanout_limit' | 'rate_limit';

/** Copy of the note each drop reason shows in the sender's thread. */
export const DROP_NOTE_TEXT: Record<DropReason, string> = {
  hop_limit: 'Stopped: too many hand-offs in a row',
  wake_limit: 'Stopped: too many agents woken in this conversation',
  fanout_limit: 'Stopped: this task sent too many messages',
  rate_limit: 'Stopped: hourly agent message limit reached',
};

/** Copy of the note for a drop reason this client does not know. */
export const DROP_NOTE_FALLBACK = 'Stopped: a message to another agent was not delivered';

/** Id of the pending row once it has stalled; Retry on it resends the latest user message. */
export const STALLED_ID = 'stalled';

/** Reason of the 'note' turn shown after the user cancels a pending turn. */
export const CANCELLED_REASON = 'cancelled';

/** How far a pending turn has got without news: thinking, then still working, then stalled. */
export type PendingPhase = 'thinking' | 'still' | 'stalled';

/** What the thread shows in place of an endless typing indicator while a turn is pending. */
export interface PendingView {
  /** 'waiting' means an approval is open: the timers are paused and nothing is stalled. */
  phase: PendingPhase | 'waiting';
  /** Retries already made of the message this turn answers (for the 'Still failing' line). */
  retryCount: number;
}

/** One rendered turn of the thread. */
export interface Turn {
  id: string;
  /**
   * 'error' turns carry the reason a send failed; 'failure' turns are a task that failed (code,
   * task id and time, never the backend's raw text); 'agent-message' turns are
   * agent-to-agent messages (their text is untrusted and must render as plain text); 'note'
   * turns are muted lines for a message that was refused or dropped, or a turn the user stopped.
   */
  role: 'user' | 'agent' | 'error' | 'failure' | 'agent-message' | 'note';
  /** 'failure' turns: why the task failed. */
  code?: FailureCode;
  /** 'failure' turns: the task that failed. */
  taskId?: string;
  /** 'failure' turns: the user turn whose message failed. */
  userTurnId?: string;
  /** 'failure' turns: how often that message was already retried. */
  retryCount?: number;
  text: string;
  agentId?: string;
  /** Sender of an 'agent-message' turn. */
  senderAgentId?: string;
  /** Recipient of an 'agent-message' turn. */
  recipientAgentId?: string;
  /** Hop count of an 'agent-message' turn. */
  hop?: number;
  /** Correlation id shared by every message of one delegation chain ('agent-message' turns). */
  correlationId?: string;
  /** Thread the 'agent-message' turn belongs to. */
  threadId?: string;
  /** Delegation or handoff, derived from the hop of an 'agent-message' turn. */
  kind?: MessageKind;
  /** ISO time the agent replied, taken from the reply event when it carries one. */
  at?: string;
  /** 'user' turns: true once the turn's message.received event was applied (sent or loaded). */
  confirmed?: boolean;
  /** Reason of a 'note' turn, as the agent.message.dropped event carries it. */
  reason?: string;
  /** Room 'note' turns: the event type, which selects the wording. */
  roomEvent?: 'room.wake_capped' | 'room.mention_ignored' | 'room.no_target';
  /** room.wake_capped notes: members that were addressed but not woken. */
  droppedAgentIds?: string[];
  /** room.wake_capped notes: how many members one message may wake. */
  limit?: number;
  /** room.mention_ignored notes: the mentioned handle that is not a member. */
  handle?: string;
}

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
  /** The user stopped waiting; the client forgets the pending tasks. */
  | { type: 'cancel' }
  /** Retry of a failed (or stalled) turn: same user message, new attempt. */
  | { type: 'retried'; id: string; quiet?: boolean }
  /** The retry could not be sent: put the failure card back. */
  | { type: 'retryFailed'; turn?: Turn; quiet?: boolean; message: string }
  | { type: 'event'; event: ThreadItem; threadId: string };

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
};
