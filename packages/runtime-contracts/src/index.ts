import { z } from 'zod';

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
  agentMessage: 'agent.message',
} as const;

/** Every event type the platform itself emits; triggers never fire on these. */
export const INTERNAL_EVENT_TYPES: ReadonlySet<string> = new Set<string>(
  Object.values(EVENT_TYPES),
);

/** Name of the Temporal task workflow. */
export const TASK_WORKFLOW_NAME = 'taskWorkflow';

/** Temporal signal the guard sends to a task workflow when an approval resolves. */
export const APPROVAL_RESOLVED_SIGNAL = 'approvalResolved';
/** Max time a workflow waits for approvals; matches the guard's APPROVAL_TTL_SECS (86400). */
export const APPROVAL_WAIT_MS = 86_400_000;
/** Max approval wait rounds per task. */
export const MAX_APPROVAL_WAITS = 8;

/** Union of all event type strings. */
export type EventType = (typeof EVENT_TYPES)[keyof typeof EVENT_TYPES];

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const MAX_TEXT_LENGTH = 8000;
const MAX_CONVERSATION_REF_LENGTH = 2048;
const MAX_EXTERNAL_USER_ID_LENGTH = 256;
/** Max items in one channel-gateway notify call. */
export const MAX_NOTIFY_ITEMS = 50;

const ulid = z.string().regex(ULID_PATTERN);

/** Max UTF-8 size in bytes of an agent message's text. */
export const MAX_AGENT_MESSAGE_TEXT_BYTES = 16384;
/** Max length of a sender-scoped agent message idempotency key. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

/** Zod schema of an agent message priority. */
export const agentPrioritySchema = z.enum(['normal', 'high']);

/**
 * Zod schema of one agent-to-agent message (mirrors proto runtime.v1.AgentMessage).
 * Stored in runtime.agent_message; its agent.message event row has trust='untrusted' and
 * source='agent:<senderAgentId>'. `text` is LLM-written and untrusted.
 */
export const agentMessageSchema = z.object({
  id: ulid,
  userId: ulid,
  senderAgentId: ulid,
  recipientAgentId: ulid,
  threadId: ulid,
  correlationId: ulid,
  inReplyTo: ulid.optional(),
  idempotencyKey: z.string().min(1).max(MAX_IDEMPOTENCY_KEY_LENGTH),
  hop: z.number().int().min(0),
  senderTaskId: ulid,
  text: z
    .string()
    .min(1)
    .refine((t) => new TextEncoder().encode(t).length <= MAX_AGENT_MESSAGE_TEXT_BYTES, {
      message: `text exceeds ${MAX_AGENT_MESSAGE_TEXT_BYTES} bytes`,
    }),
  priority: agentPrioritySchema.default('normal'),
});

/** An agent-to-agent message. */
export type AgentMessage = z.infer<typeof agentMessageSchema>;

/**
 * Zod schema of the agent.message event payload: the envelope minus `text` (which lives only
 * in runtime.agent_message, never in the event payload), with `id` carried as `messageId`.
 * The event row has trust='untrusted' and source='agent:<senderAgentId>'.
 */
export const agentMessageEventPayloadSchema = agentMessageSchema
  .omit({ id: true, text: true })
  .extend({ messageId: ulid });

/** Payload of agent.message. */
export type AgentMessageEventPayload = z.infer<typeof agentMessageEventPayloadSchema>;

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
  userId: ulid,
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
  userId: ulid,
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
}

/** JSON-serialisable state of a step suspended on approvals. */
export interface StepState {
  messages: ModelMessage[];
  pending: PendingToolUse[];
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

const modelBlockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('tool_use'),
    id: z.string(),
    name: z.string(),
    input: jsonValueSchema,
  }),
  z.object({
    type: z.literal('tool_result'),
    toolUseId: z.string(),
    content: z.string(),
    isError: z.boolean(),
  }),
]);

/** Zod schema of StepState. */
export const stepStateSchema = z.object({
  messages: z.array(
    z.object({ role: z.enum(['user', 'assistant']), blocks: z.array(modelBlockSchema) }),
  ),
  pending: z.array(
    z.object({
      toolUseId: z.string(),
      modelName: z.string(),
      input: jsonValueSchema,
      requestId: z.string(),
    }),
  ),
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
}

/** Result of a runAgentStep activity. */
export type StepResult =
  | { kind: 'replied'; replyEventId: string }
  | { kind: 'awaiting_approval'; approvalIds: string[]; state: StepState };

/** Payload of task.created. */
export interface TaskCreatedPayload {
  taskId: string;
  ownerAgentId: string;
  threadId: string;
}

/** Payload of task.completed. */
export interface TaskCompletedPayload {
  taskId: string;
  threadId: string;
  replyEventId: string;
}

/** Payload of task.failed. */
export interface TaskFailedPayload {
  taskId: string;
  threadId: string;
  error: string;
}

/** Payload of step.model_call (summary only). */
export interface StepModelCallPayload {
  taskId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

/** Payload of agent.reply. */
export interface AgentReplyPayload {
  taskId: string;
  threadId: string;
  agentId: string;
  text: string;
}

/** Payload of trigger.fired. */
export interface TriggerFiredPayload {
  triggerId: string;
  agentId: string;
  kind: 'schedule' | 'event';
  definitionVersion: number;
  matchedEventId?: string;
  taskId: string;
}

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
}

/** Conversation context returned by buildContext. */
export interface RunContext {
  turns: { role: string; text: string; createdAt: string }[];
  memoryItems: { kind: string; content: string; scope: string }[];
}

/** Activities implemented by agent-runtime. */
export interface RuntimeActivities {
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
