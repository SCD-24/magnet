import { z } from 'zod';
import { ulid, userUlid } from './ulid.js';
import type { RunContext } from './run-context.js';
import { stepModelUsageSchema, type StepModelUsage } from './task-events.js';

export * from './agent-message.js';
export * from './control.js';
export * from './room-events.js';
export * from './run-context.js';
export * from './task-events.js';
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
  agentWakeEventAbandoned: 'agent_wake.event_abandoned',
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

/** Zod schema of the message.received payload. */
export const messageReceivedSchema = z.object({
  channel: channelOriginSchema.optional(),
  threadId: ulid,
  text: z.string().trim().min(1).max(MAX_TEXT_LENGTH),
  targetAgentId: ulid.optional(),
  mentions: z.array(z.string()).default([]),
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

/** One content block of a model message (mirrors the proto ContentBlock). */
export type ModelBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; content: string; isError: boolean };

/** One model conversation turn. */
export interface ModelMessage {
  role: 'user' | 'assistant';
  blocks: ModelBlock[];
}

/** A tool call awaiting an approval decision. */
export interface PendingToolUse {
  toolUseId: string;
  modelName: string;
  input: unknown;
  requestId: string;
  /** Set when the Guard refused a computer action because the user holds the control lock. */
  awaitControl?: boolean;
}

/** A tool_result content block. */
export type ToolResultModelBlock = Extract<ModelBlock, { type: 'tool_result' }>;

/** Model usage accumulated by a step's rounds so far (JSON-safe: plain numbers, no bigint). */
export interface StepUsage {
  model: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Summed cost in micro-dollars over the rounds that reported pricing; absent when none did. */
  costUsdMicros?: number;
  /** False when any reporting round lacked catalogue pricing; absent when no round reported. */
  pricingKnown?: boolean;
  /** True when costUsdMicros includes a conservative estimate for an unpriced round. */
  costEstimated?: boolean;
  /** provider:model of the class default that was unavailable before a round was served. */
  fallbackFrom?: string;
  /** Provider calls made so far; absent in usage written before it existed. */
  calls?: number;
  /** Usage per (provider, model) so far; absent in usage written before it existed. */
  byModel?: StepModelUsage[];
}

/** JSON-serialisable state of a step suspended on approvals or agent message sends. */
export interface StepState {
  messages: ModelMessage[];
  pending: PendingToolUse[];
  /** Usage of the rounds that ran before the step suspended; seeds the resumed step's totals. */
  usage?: StepUsage;
  /** Tool results the workflow produced for the step (send_agent_message); merged on resume. */
  completed?: ToolResultModelBlock[];
}

/** A JSON value (what survives JSON.stringify / Temporal's JSON converter unchanged). */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Zod schema of JsonValue; rejects bigint, undefined, functions and non-finite numbers. */
export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(jsonValueSchema),
  ]),
);

const toolResultBlockSchema = z.object({
  type: z.literal('tool_result'),
  toolUseId: z.string(),
  content: z.string(),
  isError: z.boolean(),
});

const modelBlockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('tool_use'),
    id: z.string(),
    name: z.string(),
    input: jsonValueSchema,
  }),
  toolResultBlockSchema,
]);

const tokenCount = z.number().int().nonnegative();

/** Zod schema of StepUsage; strict so unknown keys and bigint are rejected. */
export const stepUsageSchema = z
  .object({
    model: z.string(),
    provider: z.string(),
    inputTokens: tokenCount,
    outputTokens: tokenCount,
    cacheReadTokens: tokenCount,
    cacheWriteTokens: tokenCount,
    costUsdMicros: tokenCount.optional(),
    pricingKnown: z.boolean().optional(),
    costEstimated: z.boolean().optional(),
    fallbackFrom: z.string().optional(),
    calls: tokenCount.optional(),
    byModel: z.array(stepModelUsageSchema).optional(),
  })
  .strict();

/** Zod schema of StepState. */
export const stepStateSchema = z.object({
  usage: stepUsageSchema.optional(),
  messages: z.array(
    z.object({ role: z.enum(['user', 'assistant']), blocks: z.array(modelBlockSchema) }),
  ),
  pending: z.array(
    z.object({
      toolUseId: z.string(),
      modelName: z.string(),
      input: jsonValueSchema,
      requestId: z.string(),
      awaitControl: z.boolean().optional(),
    }),
  ),
  completed: z.array(toolResultBlockSchema).optional(),
});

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
}

/** Result of a runAgentStep activity. */
export type StepResult =
  | { kind: 'replied'; replyEventId: string }
  | { kind: 'awaiting_approval'; approvalIds: string[]; state: StepState }
  | { kind: 'awaiting_control'; state: StepState }
  | {
      kind: 'agent_messages';
      calls: AgentMessageCall[];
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
  threadId?: string;
}

/** Result of the sendAgentMessage activity. */
export type SendAgentMessageResult =
  | { status: 'sent'; messageId: string; duplicate: boolean }
  | { status: 'awaiting_approval'; approvalId: string }
  | { status: 'rejected'; error: string };

/** Activities implemented by agent-runtime. */
export interface RuntimeActivities {
  sendAgentMessage(input: SendAgentMessageInput): Promise<SendAgentMessageResult>;
  setTaskStatus(input: {
    userId: string;
    taskId: string;
    status: string;
    error?: string;
  }): Promise<void>;
  buildContext(input: { userId: string; agentId: string; threadId: string }): Promise<{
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
  /** Present when resuming a step suspended on approvals. */
  resume?: StepState;
}

/** Activities implemented by agent-worker. */
export interface WorkerActivities {
  runAgentStep(input: RunAgentStepInput): Promise<StepResult>;
}

/** Deterministic workflow id for a task. */
export function workflowIdFor(taskId: string): string {
  return `task-${taskId}`;
}
