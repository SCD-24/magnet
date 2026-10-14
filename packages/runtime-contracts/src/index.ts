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
} as const;

/** Union of all event type strings. */
export type EventType = (typeof EVENT_TYPES)[keyof typeof EVENT_TYPES];

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const MAX_TEXT_LENGTH = 8000;

const ulid = z.string().regex(ULID_PATTERN);

/** Zod schema of the message.received payload. */
export const messageReceivedSchema = z.object({
  threadId: ulid,
  text: z.string().trim().min(1).max(MAX_TEXT_LENGTH),
  targetAgentId: ulid.optional(),
  mentions: z.array(z.string()).default([]),
});

/** Payload of message.received. */
export type MessageReceivedPayload = z.infer<typeof messageReceivedSchema>;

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

/** Input of the task workflow. */
export interface TaskWorkflowInput {
  taskId: string;
  userId: string;
  ownerAgentId: string;
  threadId: string;
  sourceEventId: string;
  mode: string;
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
  buildContext(input: {
    userId: string;
    agentId: string;
    threadId: string;
  }): Promise<{ context: RunContext; instructions: string; modelClass: string }>;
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
}

/** Activities implemented by agent-worker. */
export interface WorkerActivities {
  runAgentStep(input: RunAgentStepInput): Promise<{ replyEventId: string }>;
}

/** Deterministic workflow id for a task. */
export function workflowIdFor(taskId: string): string {
  return `task-${taskId}`;
}
