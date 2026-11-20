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

/** Input of the mergeSubAgentWorkspaces activity: merges a round's sub-agent branches. */
export interface MergeSubAgentWorkspacesInput {
  userId: string;
  /** The parent's task. */
  taskId: string;
  parentAgentId: string;
  /** The sub-agents of this round that have a folder. */
  subAgentIds: string[];
  requestId: string;
}

/** Result of the mergeSubAgentWorkspaces activity: a note per sub-agent, and one extra line. */
export interface MergeSubAgentWorkspacesResult {
  notes: { subAgentId: string; note: string }[];
  /** One line about branches of earlier rounds that were merged now, or ''. */
  extra: string;
}
