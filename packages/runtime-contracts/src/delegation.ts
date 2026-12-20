import { z } from 'zod';

import { MAX_AGENT_HANDLE_LENGTH, agentMessageSchema } from './agent-message.js';
import type { TaskWorkflowInput } from './index.js';
import type { OriginEntry } from './provenance.js';
import type { JsonValue } from './step-state.js';

export const DELEGATE_TOOL_REF = 'magnet.delegate';
export const DELEGATE_TOOL_NAME = 'delegate_task';
export const NO_REPLY_SENTINEL = 'NO_REPLY';
export const MAX_ACCEPTANCE_CRITERIA_LENGTH = 2000;
export const DELEGATION_WAIT_MINUTES = 60;
export const DELEGATION_WRAP_UP_GRACE_MINUTES = 5;
const MS_PER_MINUTE = 60_000;
export const MAX_DELEGATION_DEPTH = 2;
export const MAX_ROOM_DELEGATION_DEPTH = 1;

export interface DelegationLimits {
  waitMs: number;
  maxDepth: number;
}

export const DEFAULT_DELEGATION_LIMITS: DelegationLimits = {
  waitMs: DELEGATION_WAIT_MINUTES * MS_PER_MINUTE,
  maxDepth: MAX_DELEGATION_DEPTH,
};

export const delegateToolInputSchema = z.object({
  recipient: z.string().trim().min(1).max(MAX_AGENT_HANDLE_LENGTH),
  task: agentMessageSchema.shape.text,
  acceptance_criteria: z.string().min(1).max(MAX_ACCEPTANCE_CRITERIA_LENGTH).optional(),
});

export type DelegateToolInput = z.infer<typeof delegateToolInputSchema>;

export const DELEGATE_TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    recipient: {
      type: 'string',
      description: "Handle of one of the user's own agents you may delegate to (e.g. @researcher).",
    },
    task: { type: 'string', description: 'The task for the teammate to complete.' },
    acceptance_criteria: {
      type: 'string',
      description: 'Optional: what a finished result must contain.',
    },
  },
  required: ['recipient', 'task'],
  additionalProperties: false,
} as const;

export interface DelegateCall {
  toolUseId: string;
  requestId: string;
  input: { [key: string]: JsonValue };
  taint?: string[];
  origin?: OriginEntry[];
}

export interface PrepareDelegationInput {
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

export type PrepareDelegationResult =
  | {
      status: 'delegated';
      messageId: string;
      childTaskId: string;
      recipientAgentId: string;
      childInput: TaskWorkflowInput;
    }
  | { status: 'awaiting_approval'; approvalId: string }
  | { status: 'rejected'; error: string };

export type DelegationOutcome = 'completed' | 'failed' | 'timed_out';

export interface CollectDelegationResultInput {
  userId: string;
  taskId: string;
  senderAgentId: string;
  messageId: string;
  childTaskId: string;
  recipientAgentId: string;
  recipientHandle?: string;
  outcome: DelegationOutcome;
  threadId?: string;
}

export interface CollectDelegationResultResult {
  content: string;
  isError: boolean;
  taint?: string[];
  origin?: OriginEntry[];
}

export interface RequestWrapUpInput {
  userId: string;
  parentTaskId: string;
  childTaskId: string;
}

export interface RequestWrapUpResult {
  requested: boolean;
}
