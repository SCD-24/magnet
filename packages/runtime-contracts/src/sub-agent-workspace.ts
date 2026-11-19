import type { TaskWorkflowInput } from './index.js';

/** Input of the prepareSubAgentWorkspace activity: makes a sub-agent's own working folder. */
export interface PrepareSubAgentWorkspaceInput {
  userId: string;
  parentAgentId: string;
  subAgentId: string;
  /** The spawn's Guard request id and idempotency key. */
  requestId: string;
  /** The child's workflow input as prepareSubAgent built it. */
  childInput: TaskWorkflowInput;
}

/** Result of the prepareSubAgentWorkspace activity: the child input to start, or why it failed. */
export type PrepareSubAgentWorkspaceResult =
  { status: 'ready'; childInput: TaskWorkflowInput } | { status: 'failed'; error: string };
