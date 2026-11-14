import { z } from 'zod';
import { ulid, userUlid } from './ulid.js';
import type {
  DelegateCall,
  PrepareDelegationInput,
  PrepareDelegationResult,
  CollectDelegationResultInput,
  CollectDelegationResultResult,
} from './delegation.js';
import type { SpawnCall, SubAgentActivities } from './sub-agent.js';
import type { RunContext } from './run-context.js';
import type { OriginEntry } from './provenance.js';
import type { JsonValue, StepState } from './step-state.js';

export * from './action-hash.js';
export * from './agent-message.js';
export * from './control.js';
export * from './delegation.js';
export * from './keep-awake.js';
export * from './markup.js';
export * from './provenance.js';
export * from './room-events.js';
export * from './run-context.js';
export * from './step-state.js';
export * from './sub-agent.js';
export * from './task-events.js';
export * from './task-feedback.js';
export * from './tool-outcome.js';
export * from './tool-started.js';
export * from './wake-when.js';
export { SYSTEM_USER_ID, isUserUlid, userUlid } from './ulid.js';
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
  roomPauseResumed: 'room.pause_resumed',
  roomLeadChanged: 'room.lead_changed',
  agentWakeEventAbandoned: 'agent_wake.event_abandoned',
  toolOutcome: 'tool.outcome',
  toolStarted: 'tool.started',
  taskFeedback: 'task.feedback',
  brainLessonServed: 'brain.lesson_served',
  accountApproved: 'account.approved',
  accountRejected: 'account.rejected',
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

const MAX_TEXT_LENGTH = 8000;
const MAX_CONVERSATION_REF_LENGTH = 2048;
const MAX_EXTERNAL_USER_ID_LENGTH = 256;
/** Max items in one channel-gateway notify call. */
export const MAX_NOTIFY_ITEMS = 50;

/** Zod schema of a channel kind. */
export const channelKindSchema = z.enum(['slack', 'teams', 'email', 'sms']);

/** Channel kind: slack, teams, email or sms. */
export type ChannelKind = z.infer<typeof channelKindSchema>;

/** Zod schema of where a message came from / where a notification goes. */
export const channelOriginSchema = z.object({
  kind: channelKindSchema,
  conversationRef: z.string().max(MAX_CONVERSATION_REF_LENGTH),
  externalUserId: z.string().max(MAX_EXTERNAL_USER_ID_LENGTH),
});

/** Channel origin of a message. */
export type ChannelOrigin = z.infer<typeof channelOriginSchema>;

/** Max attachment references on one message. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** Reserved shared-file path prefix under which chat attachment bytes live. */
export const ATTACHMENT_PATH_PREFIX = 'uploads/';
const MAX_ATTACHMENT_PATH_LENGTH = 1024;
const MAX_ATTACHMENT_NAME_LENGTH = 255;
const MAX_MEDIA_TYPE_LENGTH = 255;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Zod schema of a pinned reference to an uploaded shared file: the exact version and content
 * hash the sender attached. Bytes never travel in events; readers fetch them by reference.
 */
export const attachmentRefSchema = z.object({
  path: z
    .string()
    .max(MAX_ATTACHMENT_PATH_LENGTH)
    .refine(
      (p) =>
        p.startsWith(ATTACHMENT_PATH_PREFIX) &&
        p.length > ATTACHMENT_PATH_PREFIX.length &&
        !p.split('/').some((seg) => seg === '..' || seg === '.'),
      { error: `path must be a file under ${ATTACHMENT_PATH_PREFIX}` },
    ),
  version: z.number().int().positive(),
  sha256: z.string().regex(SHA256_HEX),
  name: z.string().min(1).max(MAX_ATTACHMENT_NAME_LENGTH),
  mediaType: z.string().min(1).max(MAX_MEDIA_TYPE_LENGTH),
  size: z.number().int().nonnegative(),
});

/** Pinned reference to an uploaded shared file attached to a message. */
export type AttachmentRef = z.infer<typeof attachmentRefSchema>;

/** Zod schema of the attachments list of one message (at most MAX_ATTACHMENTS_PER_MESSAGE). */
export const attachmentsSchema = z.array(attachmentRefSchema).max(MAX_ATTACHMENTS_PER_MESSAGE);

/** Object shape of message.received before the text-or-attachments rule; use for omit/extend. */
export const messageReceivedBaseSchema = z.object({
  channel: channelOriginSchema.optional(),
  threadId: ulid,
  text: z.string().trim().max(MAX_TEXT_LENGTH).default(''),
  targetAgentId: ulid.optional(),
  mentions: z.array(z.string()).default([]),
  attachments: attachmentsSchema.optional(),
});

/**
 * Refinement shared by every schema built on messageReceivedBaseSchema: a message needs text or
 * at least one attachment.
 * @param m - parsed message fields.
 * @returns true when the message carries text or attachments.
 */
export function hasTextOrAttachments(m: { text: string; attachments?: unknown[] | undefined }) {
  return m.text.length > 0 || (m.attachments?.length ?? 0) > 0;
}

/** Zod schema of the message.received payload. */
export const messageReceivedSchema = messageReceivedBaseSchema.refine(hasTextOrAttachments, {
  error: 'message needs text or an attachment',
  path: ['text'],
});

/** Payload of message.received. */
export type MessageReceivedPayload = z.infer<typeof messageReceivedSchema>;

/** Zod schema of a channel-gateway inbound message request. */
export const channelMessageRequestSchema = z.object({
  userId: userUlid,
  threadId: ulid,
  text: z.string().trim().min(1).max(MAX_TEXT_LENGTH),
  channel: channelOriginSchema,
});

/** Channel-gateway inbound message request. */
export type ChannelMessageRequest = z.infer<typeof channelMessageRequestSchema>;

const notifyItemSchema = z.object({
  kind: z.enum(['reply', 'result', 'blocker', 'approval']),
  text: z.string().max(MAX_TEXT_LENGTH),
  approval: z
    .object({
      approvalId: z.string(),
      riskClass: z.string(),
      summary: z.string(),
      expiresAt: z.string(),
      code: z.string().optional(),
      webLink: z.string().optional(),
    })
    .optional(),
});

/** Zod schema of a channel-gateway notify request. */
export const notifyRequestSchema = z.object({
  userId: userUlid,
  agentId: ulid,
  taskId: ulid.optional(),
  destination: channelOriginSchema,
  items: z.array(notifyItemSchema).min(1).max(MAX_NOTIFY_ITEMS),
});

/** Channel-gateway notify request. */
export type NotifyRequest = z.infer<typeof notifyRequestSchema>;

/** One item of a notify request. */
export type NotifyItem = z.infer<typeof notifyItemSchema>;

/** Zod schema of the approvalResolved signal payload (JSON, json/plain). */
export const approvalResolvedSignalSchema = z.object({
  approvalId: z.string(),
  approved: z.boolean(),
});

/** Payload of the approvalResolved signal. */
export type ApprovalResolvedSignal = z.infer<typeof approvalResolvedSignalSchema>;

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
  | { kind: 'awaiting_approval'; approvalIds: string[]; state: StepState }
  | { kind: 'awaiting_control'; state: StepState }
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
  /** Where the waking agent turn read its content; display only. */
  origin?: OriginEntry[];
  /** Pinned attachment references of the waking message; optional for in-flight replay. */
  attachments?: AttachmentRef[];
  /** Other members the waking room message named but did not wake (handles as written); absent = none. */
  alsoNamed?: string[];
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
  setTaskStatus(input: {
    userId: string;
    taskId: string;
    status: string;
    error?: string;
  }): Promise<void>;
  buildContext(input: {
    userId: string;
    agentId: string;
    threadId: string;
    /** The task whose pinned definition version is loaded; unset loads the active one. */
    taskId?: string;
    /** The task has no user present (TaskWorkflowInput.unattended); optional for replay. */
    unattended?: boolean;
  }): Promise<{
    context: RunContext;
    instructions: string;
    modelClass: string;
    tools: AgentTool[];
    definitionVersion: string;
    /** Pinned provider/model of the agent definition; absent when the definition sets none. */
    model?: { provider: string; id: string };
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
  /** Inherited from the waking agent turn; display only. */
  origin?: OriginEntry[];
  /** Present when resuming a step suspended on approvals. */
  resume?: StepState;
  /** Pinned attachment references of the waking message; optional so in-flight workflows replay. */
  attachments?: AttachmentRef[];
  /** Members the waking message also named but did not wake; optional so in-flight workflows replay. */
  alsoNamed?: string[];
}

/** Activities implemented by agent-worker. */
export interface WorkerActivities {
  runAgentStep(input: RunAgentStepInput): Promise<StepResult>;
}

/** Deterministic workflow id for a task. */
export function workflowIdFor(taskId: string): string {
  return `task-${taskId}`;
}
