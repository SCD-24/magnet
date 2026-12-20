import type { TaskWorkflowInput } from './index.js';

export interface PrepareSubAgentWorkspaceInput {
  userId: string;
  parentAgentId: string;
  subAgentId: string;
  requestId: string;
  childInput: TaskWorkflowInput;
}

export type PrepareSubAgentWorkspaceResult =
  { status: 'ready'; childInput: TaskWorkflowInput } | { status: 'failed'; error: string };

export interface MergeSubAgentWorkspacesInput {
  userId: string;
  taskId: string;
  parentAgentId: string;
  subAgentIds: string[];
  requestId: string;
}

export interface MergeSubAgentWorkspacesResult {
  notes: { subAgentId: string; note: string }[];
  extra: string;
}
