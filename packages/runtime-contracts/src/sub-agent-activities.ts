import type { TaskWorkflowInput } from './index.js';
import type { OriginEntry } from './provenance.js';
import type { JsonValue } from './step-state.js';
import type {
  MergeSubAgentWorkspacesInput,
  MergeSubAgentWorkspacesResult,
  PrepareSubAgentWorkspaceInput,
  PrepareSubAgentWorkspaceResult,
} from './sub-agent-workspace.js';

/** A spawn_subagent call the worker hands to the task workflow. */
export interface SpawnCall {
  toolUseId: string;
  /** ULID: the Guard request id and the spawn idempotency key; stable across retries. */
  requestId: string;
  /** The model-written tool input; validated by the prepareSubAgent activity. */
  input: { [key: string]: JsonValue };
  taint?: string[];
  origin?: OriginEntry[];
  /**
   * Set only by the worker's plan executor after the store accepted a review request; never read
   * from model input. The runtime then builds the name, brief, tools and skills itself and
   * ignores `input`.
   */
  review?: { reviewId: string };
  /**
   * A worker-executed plan action the runtime finishes by running a check run or a gate; never a
   * sub-agent. Set only by the worker's plan executor; a call never carries both marks.
   */
  planRun?: { runId: string };
}

/** Input of the prepareSubAgent activity. */
export interface PrepareSubAgentInput {
  userId: string;
  /** The parent's task. */
  taskId: string;
  parentAgentId: string;
  definitionVersion: string;
  requestId: string;
  input: unknown;
  taint?: string[];
  origin?: OriginEntry[];
  threadId?: string;
  /** True when the parent task runs with no user present; the sub-agent then does too. */
  unattended?: boolean;
  /**
   * Set only by the worker's plan executor after the store accepted a review request; never read
   * from model input. The runtime then builds the name, brief, tools and skills itself and
   * ignores `input`.
   */
  review?: { reviewId: string };
}

/** How a sub-agent ended, as seen by its parent workflow. */
export type SubAgentOutcome = 'completed' | 'failed' | 'timed_out';

/** Input of the collectSubAgentResult activity. */
export interface CollectSubAgentResultInput {
  userId: string;
  /** The parent's task. */
  taskId: string;
  parentAgentId: string;
  subAgentId: string;
  childTaskId: string;
  name: string;
  outcome: SubAgentOutcome;
}

/** Result of the collectSubAgentResult activity: the framed tool result for the model. */
export interface CollectSubAgentResultResult {
  content: string;
  isError: boolean;
  taint?: string[];
  origin?: OriginEntry[];
}

/** Input of the endSubAgents activity. */
export interface EndSubAgentsInput {
  userId: string;
  /** The task whose sub-agents (and their descendants) are ended. */
  taskId: string;
}

/** Result of the prepareSubAgent activity. */
export type PrepareSubAgentResult =
  | {
      status: 'started';
      subAgentId: string;
      childTaskId: string;
      name: string;
      childInput: TaskWorkflowInput;
      /**
       * Set when the sub-agent gets a folder of its own that is not made yet: the workflow then
       * calls prepareSubAgentWorkspace before it starts the child.
       */
      workspace?: 'pending';
    }
  | { status: 'awaiting_approval'; approvalId: string }
  | { status: 'rejected'; error: string };

/** The sub-agent activities of agent-runtime; all optional until it wires sub-agents. */
export interface SubAgentActivities {
  /** Callers must not call it when unset. */
  prepareSubAgent?(input: PrepareSubAgentInput): Promise<PrepareSubAgentResult>;
  /** Collects a finished sub-agent's result. */
  collectSubAgentResult?(input: CollectSubAgentResultInput): Promise<CollectSubAgentResultResult>;
  /** Ends a task's running sub-agents. */
  endSubAgents?(input: EndSubAgentsInput): Promise<void>;
  /** Makes a sub-agent's own working folder before its child starts. */
  prepareSubAgentWorkspace?(
    input: PrepareSubAgentWorkspaceInput,
  ): Promise<PrepareSubAgentWorkspaceResult>;
  /** Merges the branches of a round's finished sub-agents into the plan's branch. */
  mergeSubAgentWorkspaces?(
    input: MergeSubAgentWorkspacesInput,
  ): Promise<MergeSubAgentWorkspacesResult>;
}
