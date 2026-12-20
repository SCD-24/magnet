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

export const STALLED_ID = 'stalled';

export const CANCELLED_REASON = 'cancelled';

export type PendingPhase = 'thinking' | 'still' | 'stalled' | 'queued';

export interface PendingView {
  phase: PendingPhase | 'waiting' | 'question' | 'queued-question' | 'paused';
  pausedSince?: string;
  retryCount: number;
  tools?: ToolProgressItem[];
  stop?: StopPhase;
  facts?: TaskFacts;
  askTaskId?: string;
  status?: AliveStatus;
}

export interface TaskFacts {
  startedAt?: string;
  lastAt?: string;
  status?: AliveStatus;
  tools: ToolProgressItem[];
}

export type ToolState =
  'running' | 'waiting' | 'done' | 'failed' | 'denied' | 'expired' | 'stopped' | 'paused';

export interface ToolProgressItem {
  requestId: string;
  label: string;
  state: ToolState;
  startedAt?: string;
  target?: ToolTarget;
}

export type TaskVerdict = 'up' | 'down';

export interface LessonUse {
  lessonId: string;
  servedId: string;
  title: string;
  workedCount: number;
}

export interface TaskExtras extends BlockedExtras {
  lessons?: LessonUse[];
  verdict?: TaskVerdict;
  finished?: boolean;
}

export type RoutineLink = Record<'id' | 'name' | 'runThreadId' | 'replyEventId', string>;

export interface Turn extends BlockedExtras, WorkItemNoteExtras {
  id: string;
  role: 'user' | 'agent' | 'error' | 'failure' | 'agent-message' | 'note';
  code?: FailureCode;
  taskId?: string;
  upstreamStatus?: number | undefined;
  failureMessage?: string | undefined;
  userTurnId?: string;
  eventId?: string;
  retryCount?: number;
  text: string;
  origin?: unknown;
  agentId?: string;
  senderAgentId?: string;
  recipientAgentId?: string;
  hop?: number;
  correlationId?: string;
  threadId?: string;
  senderThreadId?: string;
  kind?: MessageKind;
  inReplyTo?: string;
  lessons?: LessonUse[];
  verdict?: TaskVerdict;
  finished?: boolean;
  routine?: RoutineLink;
  at?: string;
  attachments?: AttachmentRef[];
  confirmed?: boolean;
  side?: boolean;
  inherited?: boolean;
  reason?: string;
  roomEvent?: 'room.wake_capped' | 'room.mention_ignored' | 'room.no_target' | 'room.lead_changed';
  droppedAgentIds?: string[];
  limit?: number;
  handle?: string;
  leadAgentId?: string | null;
  resumed?: boolean;
  skippedAgentIds?: string[];
}

export {
  resendArgs,
  previousUser,
  votableTask,
  isAttachmentOnly,
  attachmentLabel,
} from './turnHelpers';

export interface ChatState {
  turns: Turn[];
  pending: string[];
  awaiting: number;
  working: boolean;
  tasks: string[];
  seen: string[];
  closed: Record<string, FailureCode | null>;
  phase: PendingPhase;
  activity: number;
  retries: Record<string, number>;
  abandoned: number;
  owners: Record<string, string>;
  correlations: Record<string, string>;
  taskPhase: Record<string, PendingPhase>;
  taskActivity: Record<string, number>;
  taskTimes?: Record<string, { startedAt?: string; lastAt?: string }>;
  taskStatus?: Record<string, AliveStatus>;
  extras?: Record<string, TaskExtras>;
  toolProgress?: Record<string, ToolProgressItem[]>;
  toolApprovals?: Record<string, Record<string, 'asked' | 'decided'>>;
  subAgents?: Record<string, number>;
  stopping?: Record<string, StopPhase>;
  controlHolds?: Record<string, { since?: string; backAt?: string }>;
}

export type ChatAction =
  | {
      type: 'sent';
      turn: Turn;
      quiet?: boolean;
    }
  | { type: 'sendFailed'; message: string }
  | { type: 'phase'; phase: Exclude<PendingPhase, 'thinking'> }
  | { type: 'touch' }
  | { type: 'taskPhase'; taskId: string; phase: Exclude<PendingPhase, 'thinking'> }
  | { type: 'retried'; id: string; quiet?: boolean }
  | { type: 'retryFailed'; turn?: Turn; quiet?: boolean; message: string }
  | { type: 'event'; event: ThreadItem; threadId: string }
  | { type: 'alive'; taskId: string; queued?: boolean; status?: AliveStatus }
  | StopAction;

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
