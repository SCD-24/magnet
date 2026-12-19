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
export { SYSTEM_USER_ID, isUserUlid, userUlid } from './ulid.js';
export {
  THREAD_COMPUTER_RESTARTED_KINDS,
  threadComputerRestartedPayloadSchema,
} from './thread-computer-restarted.js';
export type { ThreadComputerRestartedPayload } from './thread-computer-restarted.js';
/** Temporal task queue served by agent-runtime (workflows + runtime activities). */
export const AGENT_RUNTIME_QUEUE = 'agent-runtime';
/** Temporal task queue served by agent-worker (agent step activities). */
export const AGENT_WORKER_QUEUE = 'agent-worker';

/** Event types appended to the event log on the message path. */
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

/** Every event type the platform itself emits; triggers never fire on these. */
export const INTERNAL_EVENT_TYPES: ReadonlySet<string> = new Set(Object.values(EVENT_TYPES));

/** Name of the Temporal task workflow. */
export const TASK_WORKFLOW_NAME = 'taskWorkflow';

/** Temporal signal the guard sends to a task workflow when an approval resolves. */
export const APPROVAL_RESOLVED_SIGNAL = 'approvalResolved';
/** Max time a workflow waits for approvals; matches the guard's APPROVAL_TTL_SECS (86400). */
export const APPROVAL_WAIT_MS = 86_400_000;
/** Failure message of an unattended task whose approval expired. */
export const APPROVAL_EXPIRED_ERROR = 'approval_expired';
/** Max approval wait rounds per task. */
export const MAX_APPROVAL_WAITS = 8;
/** Union of all event type strings. */
export type EventType = (typeof EVENT_TYPES)[keyof typeof EVENT_TYPES];

/** Zod schema of the approvalResolved signal payload (JSON, json/plain). */
export const approvalResolvedSignalSchema = z.object({
  approvalId: z.string(),
  approved: z.boolean(),
});

/** Payload of the approvalResolved signal. */
export type ApprovalResolvedSignal = z.infer<typeof approvalResolvedSignalSchema>;

/** Zod schema of the thread.compact_requested payload; a room request may name no agent. */
export const threadCompactRequestedPayloadSchema = z.object({
  threadId: ulid,
  agentId: ulid.optional(),
});

/** Payload of thread.compact_requested. */
export type ThreadCompactRequestedPayload = z.infer<typeof threadCompactRequestedPayloadSchema>;

/** Zod schema of the thread.compacted payload; turns up to `summaryUntil` are summarised. */
export const threadCompactedPayloadSchema = z.object({
  threadId: ulid,
  summaryUntil: z.iso.datetime({ offset: true }),
  turnCount: z.number().int().nonnegative(),
});

/** Payload of thread.compacted. */
export type ThreadCompactedPayload = z.infer<typeof threadCompactedPayloadSchema>;

/** Provider-neutral reasoning effort levels; the model gateway maps them per provider. */
export const EFFORT_LEVELS = ['low', 'medium', 'high'] as const;

/** A provider-neutral reasoning effort level. */
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** A tool exposed to the model for an agent. */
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
  /** The action's risk class ('read', 'spend', ...) from the catalog; absent means not a read. */
  risk?: string;
  /** 'open_pr' or 'merge_pr' from the listed connector catalogue; absent for every other tool. */
  devRole?: string;
}

/** A send_agent_message call the worker hands to the task workflow (never proposed by the worker). */
export interface AgentMessageCall {
  toolUseId: string;
  /** ULID: the Guard request id and the message idempotency key; stable across retries. */
  requestId: string;
  /** The model-written tool input; validated by the sendAgentMessage activity. */
  input: { [key: string]: JsonValue };
  /** Guard taint labels of the sender's round (e.g. ["web"]); absent on old payloads = []. */
  taint?: string[];
  /** Where the sender's round read its content; display only. */
  origin?: OriginEntry[];
}

/** Result of a runAgentStep activity. */
export type StepResult =
  | { kind: 'replied'; replyEventId: string }
  /** A room turn with nothing to say: no reply was written; only its model spend was recorded. */
  | { kind: 'silent' }
  | {
      kind: 'awaiting_approval';
      approvalIds: string[];
      state: StepState;
      /** Guard reason codes of the ASKs (policy_decision.reason); absent on older workers. */
      approvalReasons?: string[];
    }
  | { kind: 'awaiting_control'; state: StepState }
  | {
      /**
       * The step asked the user an option question (question.asked is already written) and waits
       * for the answer. `toolUseId` is the ask call's tool_use id: the workflow resumes the step
       * with a tool_result for it in `state.completed`, so the call must not stay in `state.pending`.
       */
      kind: 'awaiting_question';
      toolUseId: string;
      questionId: string;
      /** ISO time after which the question can no longer be answered. */
      expiresAt: string;
      state: StepState;
    }
  | { kind: 'continue'; state: StepState } // near the activity time limit: run a fresh step, no wait
  | {
      kind: 'agent_messages';
      calls: AgentMessageCall[];
      /** Approvals of other tool calls in the same round that still need a decision. */
      approvalIds: string[];
      state: StepState;
    }
  | {
      kind: 'delegations';
      calls: DelegateCall[];
      /** spawn_subagent calls of the same round, run alongside the delegations; absent = none. */
      spawnCalls?: SpawnCall[];
      /** send_agent_message calls of the same round, run as in agent_messages. */
      messageCalls: AgentMessageCall[];
      /** Approvals of other tool calls in the same round that still need a decision. */
      approvalIds: string[];
      state: StepState;
    };

/** Task execution mode. */
export type TaskMode = 'normal' | 'proactive';

/** Input of the task workflow. */
export interface TaskWorkflowInput {
  taskId: string;
  userId: string;
  ownerAgentId: string;
  threadId: string;
  sourceEventId: string;
  mode: TaskMode;
  userText: string;
  /** Routine run, no human attending; optional for in-flight replay. */
  unattended?: boolean;
  /** Guard taint labels inherited from the waking agent turn, kept for the whole run; absent = []. */
  taint?: string[];
  /**
   * True only when `taint` is known to hold every source of the waking turn: set for a human
   * message (it inherits no labels). Absent on every agent wake, delegation and routine start, and
   * on old payloads: read as false, so the turn rows of the run are stored as incomplete.
   */
  taintComplete?: boolean;
  /** Where the waking agent turn read its content; display only. */
  origin?: OriginEntry[];
  /** Pinned attachment references of the waking message; optional for in-flight replay. */
  attachments?: AttachmentRef[];
  /** Other members the waking room message named but did not wake (handles as written); absent = none. */
  alsoNamed?: string[];
  /** A side question (message.received side): it waits for no turn; optional for replay. */
  side?: boolean;
}

/** Input of the sendAgentMessage activity. */
export interface SendAgentMessageInput {
  userId: string;
  /** The sender's task. */
  taskId: string;
  senderAgentId: string;
  definitionVersion: string;
  /** ULID; the Guard request id and the idempotency key (stable across retries and resumes). */
  requestId: string;
  /** Model-written tool input (untrusted); validated by the activity. */
  input: unknown;
  /** Guard taint labels of the sender's round (e.g. ["web"]); absent on old payloads = []. */
  taint?: string[];
  /** Where the sender's round read its content; display only. */
  origin?: OriginEntry[];
  threadId?: string;
}

/** Result of the sendAgentMessage activity. */
export type SendAgentMessageResult =
  | { status: 'sent'; messageId: string; duplicate: boolean }
  | { status: 'awaiting_approval'; approvalId: string }
  | { status: 'rejected'; error: string };

/** Activities implemented by agent-runtime. */
export interface RuntimeActivities extends SubAgentActivities {
  sendAgentMessage(input: SendAgentMessageInput): Promise<SendAgentMessageResult>;
  /** Optional until agent-runtime implements delegation; callers must not call it when unset. */
  prepareDelegation?(input: PrepareDelegationInput): Promise<PrepareDelegationResult>;
  /** Optional until agent-runtime implements delegation; callers must not call it when unset. */
  collectDelegationResult?(
    input: CollectDelegationResultInput,
  ): Promise<CollectDelegationResultResult>;
  /** Optional until agent-runtime serves it (#884 B2a); the delegation wait proxies it as required. */
  requestWrapUp?(input: RequestWrapUpInput): Promise<RequestWrapUpResult>;
  setTaskStatus(input: {
    userId: string;
    taskId: string;
    status: string;
    error?: string;
  }): Promise<void>;
  /**
   * Who holds the agent's computer control lock now. 'unknown' when no computer-runtime client is
   * wired (`clientAbsent`) or the read failed. Optional so other implementers of this type need
   * not serve it; the task workflow proxies it as required.
   */
  readControlHolder?(input: {
    userId: string;
    agentId: string;
  }): Promise<{ holder: 'agent' | 'user' } | { holder: 'unknown'; clientAbsent: boolean }>;
  buildContext(input: {
    userId: string;
    agentId: string;
    threadId: string;
    /** The task whose pinned definition version is loaded; unset loads the active one. */
    taskId?: string;
    /** The task has no user present (TaskWorkflowInput.unattended); optional for replay. */
    unattended?: boolean;
    /** The task's text, used to rank memory by relevance; optional for replay. */
    query?: string;
  }): Promise<{
    context: RunContext;
    instructions: string;
    modelClass: string;
    tools: AgentTool[];
    definitionVersion: string;
    /** Pinned provider/model of the agent definition; absent when the definition sets none. */
    model?: { provider: string; id: string };
    /** The agent definition's reasoning effort; absent when it sets none. */
    effort?: EffortLevel;
  }>;
  appendTaskEvent(input: {
    taskId: string;
    userId: string;
    type: EventType;
    payload: unknown;
  }): Promise<{ eventId: string }>;
}

/** Input of the runAgentStep activity. */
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
  /** Pinned provider/model; optional so in-flight workflows replay under Temporal. */
  model?: { provider: string; id: string };
  unattended?: boolean;
  taint?: string[]; // inherited from the waking agent turn; merged into every proposal's taint
  /** Whether the inherited `taint` is known complete (TaskWorkflowInput.taintComplete); absent = no. */
  taintComplete?: boolean;
  /** Inherited from the waking agent turn; display only. */
  origin?: OriginEntry[];
  /** Present when resuming a step suspended on approvals. */
  resume?: StepState;
  /** Pinned attachment references of the waking message; optional so in-flight workflows replay. */
  attachments?: AttachmentRef[];
  /** Members the waking message also named but did not wake; optional so in-flight workflows replay. */
  alsoNamed?: string[];
  /** The agent's reasoning effort; unset leaves the model's default. Optional for replay. */
  effort?: EffortLevel;
  /** A side question: its turns stay out of the thread history. Optional for replay. */
  side?: boolean;
}

/** Input of the summariseThread activity (thread compaction). */
export interface SummariseThreadInput {
  userId: string;
  agentId: string;
  threadId: string;
}

/** Result of the summariseThread activity. */
export interface SummariseThreadResult {
  /** Empty when there was no turn to summarise (none at all, or none after an older summary). */
  summary: string;
  /** ISO time of the newest summarised turn; null when there was none: nothing is to be stored. */
  summaryUntil: string | null;
  turnCount: number;
}

/** Activities implemented by agent-worker. */
export interface WorkerActivities {
  runAgentStep(input: RunAgentStepInput): Promise<StepResult>;
  /**
   * Summarise a thread's older turns (compaction). Optional so other implementers of this type
   * need not serve it.
   */
  summariseThread?(input: SummariseThreadInput): Promise<SummariseThreadResult>;
}

/** Deterministic workflow id for a task. */
export function workflowIdFor(taskId: string): string {
  return `task-${taskId}`;
}
