import { z } from 'zod';
import type { AttachmentRef } from './channel-messages.js';
import type {
  DelegateCall,
  PrepareDelegationInput,
  PrepareDelegationResult,
  CollectDelegationResultInput,
  CollectDelegationResultResult,
  RequestWrapUpInput,
  RequestWrapUpResult,
} from './delegation.js';
import type { SpawnCall, SubAgentActivities } from './sub-agent-activities.js';
import type { RunContext } from './run-context.js';
import type { OriginEntry } from './provenance.js';
import type { JsonValue, StepState } from './step-state.js';
import { ulid } from './ulid.js';

export * from './action-hash.js';
export * from './agent-message.js';
export * from './channel-messages.js';
export * from './control.js';
export * from './delegation.js';
export * from './keep-awake.js';
export * from './markup.js';
export * from './plan-run.js';
export * from './provenance.js';
export * from './restore-fell-back.js';
export * from './room-events.js';
export * from './routine-grant.js';
export * from './run-context.js';
export * from './step-retry.js';
export * from './step-state.js';
export * from './sub-agent.js';
export * from './sub-agent-activities.js';
export * from './sub-agent-defaults.js';
export * from './sub-agent-workspace.js';
export * from './work-item-events.js';
export * from './task-events.js';
export * from './policy-reasons.js';
export * from './question-events.js';
export * from './task-feedback.js';
export * from './tool-outcome.js';
export * from './tool-started.js';
export * from './wake-when.js';
export * from './work-item-notice.js';
export {
  SYSTEM_USER_ID,
  ULID_PATTERN,
  isIanaTimeZone,
  isUlid,
  isUserUlid,
  ulid,
  userUlid,
} from './ulid.js';
export {
  THREAD_COMPUTER_RESTARTED_KINDS,
  threadComputerRestartedPayloadSchema,
} from './thread-computer-restarted.js';
export type { ThreadComputerRestartedPayload } from './thread-computer-restarted.js';
export const AGENT_RUNTIME_QUEUE = 'agent-runtime';
export const AGENT_WORKER_QUEUE = 'agent-worker';

export const EVENT_TYPES = {
  messageReceived: 'message.received',
  taskCreated: 'task.created',
  taskCompleted: 'task.completed',
  taskFailed: 'task.failed',
  taskCancelled: 'task.cancelled',
  taskCancelRequested: 'task.cancel_requested',
  stepModelCall: 'step.model_call',
  agentReply: 'agent.reply',
  approvalRequested: 'approval.requested',
  approvalDecided: 'approval.decided',
  triggerFired: 'trigger.fired',
  routineRunSkipped: 'routine.run.skipped',
  agentMessage: 'agent.message',
  agentMessageDropped: 'agent.message.dropped',
  roomWakeCapped: 'room.wake_capped',
  roomMentionIgnored: 'room.mention_ignored',
  roomNoTarget: 'room.no_target',
  roomPaused: 'room.paused',
  roomPauseResumed: 'room.pause_resumed',
  roomWakeHeld: 'room.wake_held',
  roomLeadChanged: 'room.lead_changed',
  agentWakeEventAbandoned: 'agent_wake.event_abandoned',
  toolOutcome: 'tool.outcome',
  toolStarted: 'tool.started',
  taskFeedback: 'task.feedback',
  brainLessonServed: 'brain.lesson_served',
  accountApproved: 'account.approved',
  accountRejected: 'account.rejected',
  accountErasureRequested: 'account.erasure_requested',
  accountErasureCancelled: 'account.erasure_cancelled',
  questionAsked: 'question.asked',
  questionAnswered: 'question.answered',
  questionExpired: 'question.expired',
  workItemTransitioned: 'work_item.transitioned',
  threadCompactRequested: 'thread.compact_requested',
  threadCompacted: 'thread.compacted',
  threadComputerRestarted: 'thread.computer_restarted',
} as const;

export const INTERNAL_EVENT_TYPES: ReadonlySet<string> = new Set(Object.values(EVENT_TYPES));

export const TASK_WORKFLOW_NAME = 'taskWorkflow';

export const APPROVAL_RESOLVED_SIGNAL = 'approvalResolved';
export const APPROVAL_WAIT_MS = 86_400_000;
export const APPROVAL_EXPIRED_ERROR = 'approval_expired';
export const MAX_APPROVAL_WAITS = 8;
export type EventType = (typeof EVENT_TYPES)[keyof typeof EVENT_TYPES];

export const approvalResolvedSignalSchema = z.object({
  approvalId: z.string(),
  approved: z.boolean(),
});

export type ApprovalResolvedSignal = z.infer<typeof approvalResolvedSignalSchema>;

export const threadCompactRequestedPayloadSchema = z.object({
  threadId: ulid,
  agentId: ulid.optional(),
});

export type ThreadCompactRequestedPayload = z.infer<typeof threadCompactRequestedPayloadSchema>;

export const threadCompactedPayloadSchema = z.object({
  threadId: ulid,
  summaryUntil: z.iso.datetime({ offset: true }),
  turnCount: z.number().int().nonnegative(),
  tainted: z.boolean().optional(),
});

export type ThreadCompactedPayload = z.infer<typeof threadCompactedPayloadSchema>;

export const EFFORT_LEVELS = ['low', 'medium', 'high'] as const;

export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export interface AgentTool {
  modelName: string;
  toolRef: string;
  toolId: string;
  version: number;
  action: string;
  description: string;
  inputSchema: unknown;
  destination: string;
  credentialHandle: string;
  destinationArg?: string;
  risk?: string;
  devRole?: string;
}

export interface AgentMessageCall {
  toolUseId: string;
  requestId: string;
  input: { [key: string]: JsonValue };
  taint?: string[];
  origin?: OriginEntry[];
}

export type StepResult =
  | { kind: 'replied'; replyEventId: string }
  | { kind: 'silent' }
  | {
      kind: 'awaiting_approval';
      approvalIds: string[];
      state: StepState;
      approvalReasons?: string[];
    }
  | { kind: 'awaiting_control'; state: StepState }
  | {
      kind: 'awaiting_question';
      toolUseId: string;
      questionId: string;
      expiresAt: string;
      state: StepState;
    }
  | { kind: 'continue'; state: StepState }
  | {
      kind: 'agent_messages';
      calls: AgentMessageCall[];
      approvalIds: string[];
      state: StepState;
    }
  | {
      kind: 'delegations';
      calls: DelegateCall[];
      spawnCalls?: SpawnCall[];
      messageCalls: AgentMessageCall[];
      approvalIds: string[];
      state: StepState;
    };

export type TaskMode = 'normal' | 'proactive';

export interface TaskWorkflowInput {
  taskId: string;
  userId: string;
  ownerAgentId: string;
  threadId: string;
  sourceEventId: string;
  mode: TaskMode;
  userText: string;
  unattended?: boolean;
  taint?: string[];
  taintComplete?: boolean;
  origin?: OriginEntry[];
  attachments?: AttachmentRef[];
  alsoNamed?: string[];
  side?: boolean;
  omitUserTurn?: boolean;
}

export interface SendAgentMessageInput {
  userId: string;
  taskId: string;
  senderAgentId: string;
  definitionVersion: string;
  requestId: string;
  input: unknown;
  taint?: string[];
  origin?: OriginEntry[];
  threadId?: string;
}

export type SendAgentMessageResult =
  | { status: 'sent'; messageId: string; duplicate: boolean }
  | { status: 'awaiting_approval'; approvalId: string }
  | { status: 'rejected'; error: string };

export interface RuntimeActivities extends SubAgentActivities {
  sendAgentMessage(input: SendAgentMessageInput): Promise<SendAgentMessageResult>;
  prepareDelegation?(input: PrepareDelegationInput): Promise<PrepareDelegationResult>;
  collectDelegationResult?(
    input: CollectDelegationResultInput,
  ): Promise<CollectDelegationResultResult>;
  requestWrapUp?(input: RequestWrapUpInput): Promise<RequestWrapUpResult>;
  setTaskStatus(input: {
    userId: string;
    taskId: string;
    status: string;
    error?: string;
  }): Promise<void>;
  readControlHolder?(input: {
    userId: string;
    agentId: string;
  }): Promise<{ holder: 'agent' | 'user' } | { holder: 'unknown'; clientAbsent: boolean }>;
  buildContext(input: {
    userId: string;
    agentId: string;
    threadId: string;
    taskId?: string;
    unattended?: boolean;
    query?: string;
  }): Promise<{
    context: RunContext;
    instructions: string;
    modelClass: string;
    tools: AgentTool[];
    definitionVersion: string;
    model?: { provider: string; id: string };
    effort?: EffortLevel;
  }>;
  appendTaskEvent(input: {
    taskId: string;
    userId: string;
    type: EventType;
    payload: unknown;
  }): Promise<{ eventId: string }>;
}

export interface RunAgentStepInput {
  taskId: string;
  userId: string;
  agentId: string;
  threadId: string;
  userText: string;
  instructions: string;
  modelClass: string;
  context: RunContext;
  tools: AgentTool[];
  definitionVersion: string;
  model?: { provider: string; id: string };
  unattended?: boolean;
  taint?: string[];
  taintComplete?: boolean;
  origin?: OriginEntry[];
  resume?: StepState;
  attachments?: AttachmentRef[];
  alsoNamed?: string[];
  effort?: EffortLevel;
  side?: boolean;
  sourceEventId?: string;
  omitUserTurn?: boolean;
}

export interface SummariseThreadInput {
  userId: string;
  agentId: string;
  threadId: string;
}

export interface SummariseThreadResult {
  summary: string;
  summaryUntil: string | null;
  turnCount: number;
  taint?: string[];
}

export interface WorkerActivities {
  runAgentStep(input: RunAgentStepInput): Promise<StepResult>;
  summariseThread?(input: SummariseThreadInput): Promise<SummariseThreadResult>;
}

export function workflowIdFor(taskId: string): string {
  return `task-${taskId}`;
}
