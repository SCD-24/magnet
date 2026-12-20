import type { TaskWorkflowInput } from './index.js';
import type { OriginEntry } from './provenance.js';
import type { JsonValue } from './step-state.js';
import type {
  MergeSubAgentWorkspacesInput,
  MergeSubAgentWorkspacesResult,
  PrepareSubAgentWorkspaceInput,
  PrepareSubAgentWorkspaceResult,
} from './sub-agent-workspace.js';

export interface SpawnCall {
  toolUseId: string;
  requestId: string;
  input: { [key: string]: JsonValue };
  taint?: string[];
  origin?: OriginEntry[];
  review?: { reviewId: string };
  planRun?: { runId: string };
}

export interface PrepareSubAgentInput {
  userId: string;
  taskId: string;
  parentAgentId: string;
  definitionVersion: string;
  requestId: string;
  input: unknown;
  taint?: string[];
  origin?: OriginEntry[];
  threadId?: string;
  unattended?: boolean;
  review?: { reviewId: string };
}

export type SubAgentOutcome = 'completed' | 'failed' | 'timed_out';

export interface CollectSubAgentResultInput {
  userId: string;
  taskId: string;
  parentAgentId: string;
  subAgentId: string;
  childTaskId: string;
  name: string;
  outcome: SubAgentOutcome;
}

export interface CollectSubAgentResultResult {
  content: string;
  isError: boolean;
  taint?: string[];
  origin?: OriginEntry[];
}

export interface EndSubAgentsInput {
  userId: string;
  taskId: string;
}

export type PrepareSubAgentResult =
  | {
      status: 'started';
      subAgentId: string;
      childTaskId: string;
      name: string;
      childInput: TaskWorkflowInput;
      workspace?: 'pending';
    }
  | { status: 'awaiting_approval'; approvalId: string }
  | { status: 'rejected'; error: string };

export interface SubAgentActivities {
  prepareSubAgent?(input: PrepareSubAgentInput): Promise<PrepareSubAgentResult>;
  collectSubAgentResult?(input: CollectSubAgentResultInput): Promise<CollectSubAgentResultResult>;
  endSubAgents?(input: EndSubAgentsInput): Promise<void>;
  prepareSubAgentWorkspace?(
    input: PrepareSubAgentWorkspaceInput,
  ): Promise<PrepareSubAgentWorkspaceResult>;
  mergeSubAgentWorkspaces?(
    input: MergeSubAgentWorkspacesInput,
  ): Promise<MergeSubAgentWorkspacesResult>;
}
