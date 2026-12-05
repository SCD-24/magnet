import { z } from 'zod';

import { MAX_AGENT_HANDLE_LENGTH, agentMessageSchema } from './agent-message.js';
import type { TaskWorkflowInput } from './index.js';
import type { OriginEntry } from './provenance.js';
import type { JsonValue } from './step-state.js';

/** Tool ref of the built-in delegate_task tool (the Guard rule scope and `tool_ref`). */
export const DELEGATE_TOOL_REF = 'magnet.delegate';
/** Model-facing name of the built-in delegate_task tool. */
export const DELEGATE_TOOL_NAME = 'delegate_task';
/**
 * The reply an agent in a room gives when nothing is needed from it now. The code that handles
 * replies recognises it; a delegated member's answer of exactly this (after trim) is no answer.
 */
export const NO_REPLY_SENTINEL = 'NO_REPLY';
/** Max length of the acceptance criteria in a delegate_task call. */
export const MAX_ACCEPTANCE_CRITERIA_LENGTH = 2000;
/** Minutes a coordinator waits for its delegations before cancelling them. */
export const DELEGATION_WAIT_MINUTES = 60;
/**
 * Minutes before the wait limit at which a coordinator asks a still-running delegate or sub-agent
 * to wrap up (#884 B2). The total wait stays DELEGATION_WAIT_MINUTES. Used by the two-phase wait in `workflows/delegation-runs.ts` (#884 B2b).
 */
export const DELEGATION_WRAP_UP_GRACE_MINUTES = 5;
/** Milliseconds per minute. */
const MS_PER_MINUTE = 60_000;
/** Max delegation depth: a task at this depth cannot delegate further. */
export const MAX_DELEGATION_DEPTH = 2;
/**
 * Max room delegation depth: a room's lead may delegate to a member, and a task delegated out of
 * a room cannot delegate again (the Guard's MAX_ROOM_DELEGATION_DEPTH).
 */
export const MAX_ROOM_DELEGATION_DEPTH = 1;

/** Tunable caps on delegation. */
export interface DelegationLimits {
  /** Max time in ms the coordinator waits for all delegation results. */
  waitMs: number;
  /** Deepest delegation_depth a delegated task may reach. */
  maxDepth: number;
}

/** Default delegation caps. */
export const DEFAULT_DELEGATION_LIMITS: DelegationLimits = {
  waitMs: DELEGATION_WAIT_MINUTES * MS_PER_MINUTE,
  maxDepth: MAX_DELEGATION_DEPTH,
};

/**
 * Zod schema of the delegate_task tool input as written by the model. `recipient` is an
 * owner-scoped agent handle (optionally with a leading `@`). Undeclared keys are stripped.
 * `task` and `acceptance_criteria` are LLM-written and untrusted.
 */
export const delegateToolInputSchema = z.object({
  recipient: z.string().trim().min(1).max(MAX_AGENT_HANDLE_LENGTH),
  task: agentMessageSchema.shape.text,
  acceptance_criteria: z.string().min(1).max(MAX_ACCEPTANCE_CRITERIA_LENGTH).optional(),
});

/** Parsed delegate_task tool input. */
export type DelegateToolInput = z.infer<typeof delegateToolInputSchema>;

/** JSON Schema of the delegate_task tool input, exposed to the model. */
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

/** A delegate_task call the worker hands to the task workflow (never proposed by the worker). */
export interface DelegateCall {
  toolUseId: string;
  /** ULID: the Guard request id and the delegation idempotency key; stable across retries. */
  requestId: string;
  /** The model-written tool input; validated by the prepareDelegation activity. */
  input: { [key: string]: JsonValue };
  /** Guard taint labels of the coordinator's round; absent = []. */
  taint?: string[];
  /** Where the coordinator's round read its content; display only. */
  origin?: OriginEntry[];
}

/** Input of the prepareDelegation activity. */
export interface PrepareDelegationInput {
  userId: string;
  /** The coordinator's task. */
  taskId: string;
  senderAgentId: string;
  definitionVersion: string;
  /** ULID; the Guard request id and idempotency key (stable across retries and resumes). */
  requestId: string;
  /** Model-written tool input (untrusted); validated by the activity. */
  input: unknown;
  taint?: string[];
  /** Where the coordinator's round read its content; display only. */
  origin?: OriginEntry[];
  threadId?: string;
}

/** Result of the prepareDelegation activity. */
export type PrepareDelegationResult =
  | {
      status: 'delegated';
      messageId: string;
      childTaskId: string;
      recipientAgentId: string;
      /** Full input of the child task workflow; the coordinator workflow is its only starter. */
      childInput: TaskWorkflowInput;
    }
  | { status: 'awaiting_approval'; approvalId: string }
  | { status: 'rejected'; error: string };

/** How a delegated child task ended, as seen by the coordinator workflow. */
export type DelegationOutcome = 'completed' | 'failed' | 'timed_out';

/** Input of the collectDelegationResult activity. */
export interface CollectDelegationResultInput {
  userId: string;
  /** The coordinator's task. */
  taskId: string;
  senderAgentId: string;
  /** The delegation message id (the result row's in_reply_to). */
  messageId: string;
  childTaskId: string;
  recipientAgentId: string;
  /** Handle of the delegate, for the framed result and error texts. */
  recipientHandle?: string;
  outcome: DelegationOutcome;
  threadId?: string;
}

/** Result of the collectDelegationResult activity: the framed tool result for the model. */
export interface CollectDelegationResultResult {
  content: string;
  isError: boolean;
  /** Guard taint labels of the child's reply; absent = []. */
  taint?: string[];
  /** Where the child's reply read its content; display only. */
  origin?: OriginEntry[];
}

/** Input of the requestWrapUp activity (#884 B2). */
export interface RequestWrapUpInput {
  userId: string;
  /** The coordinator's own task, taken from the workflow's task record: only its direct children can be asked. */
  parentTaskId: string;
  /** The child task that is asked to wrap up. */
  childTaskId: string;
}

/** `requested` is false when the child is not the task's own, has ended, or was already asked. */
export interface RequestWrapUpResult {
  requested: boolean;
}
