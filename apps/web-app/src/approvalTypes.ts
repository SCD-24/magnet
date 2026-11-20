/** Lifecycle state of an approval. */
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'consumed';

/** Action an agent wants to perform. */
export interface ApprovalAction {
  toolRef: string;
  destination: string;
  arguments: Record<string, unknown>;
}

/** Approval as returned by GET /v1/approvals. */
export interface Approval {
  id: string;
  taskId: string;
  agentId: string;
  threadId: string;
  action: ApprovalAction;
  riskClass: string;
  actionHash: string;
  status: ApprovalStatus;
  expiresAt: string;
  decidedAt: string | null;
  /** Whether "Always allow" can save a rule for this action. */
  convertible?: boolean;
  /** The Guard's reason when "Always allow" cannot save a rule. */
  notConvertibleReason?: string;
  /**
   * Where the content behind the action came from. null or absent means unknown, [] means none.
   * Untrusted, worker-supplied display data: entries are validated before they are shown.
   */
  origin?: ApprovalOrigin[] | null;
  /** The run the approval's task belongs to. */
  runId?: string | null;
  /** Whether the destination gate raised this approval. Absent reads as false. */
  destinationGate?: boolean;
  /** The sub-agent that raised the approval; absent or null for an ordinary approval. */
  sub_agent?: { id: string; name: string } | null;
  /** The pull-request step the approval is for; absent or null for any other approval. */
  prStage?: PrStage | null;
  /** Whether the user may answer once to stop being asked; absent reads as false. */
  prAskOnce?: boolean;
}

/** The pull-request steps that always ask the user. */
export type PrStage = 'open_pr' | 'merge_pr';

/** What the user chose for the next pull request: ask every time, or not when checks passed. */
export type PrAnswer = 'ask' | 'auto';

/** One source of content behind an approval, as reported by the worker. */
export interface ApprovalOrigin {
  host: string;
  firstSeen?: string;
  via?: string;
}

/** Page of approvals. */
export interface ApprovalsPage {
  approvals: Approval[];
  nextAfter: string | null;
}

/** Filters of GET /v1/approvals. */
export interface ApprovalsQuery {
  threadId?: string;
  status?: ApprovalStatus;
  after?: string;
  limit?: number;
}

/** Body of POST /v1/approvals/:id/decision. */
export interface DecisionInput {
  approve: boolean;
  actionHash: string;
  alwaysAllow?: boolean;
  /** How far an approval reaches; sent by destination-gate cards only. */
  scope?: DecisionScope;
  /** The ask-once choice; sent only with an approval of an ask-once open_pr approval. */
  prAnswer?: PrAnswer;
}

/** How far an approval reaches: this action only, or the rest of the run. */
export type DecisionScope = 'once' | 'run';

/** Result of a decision. */
export interface DecisionResult {
  approved: boolean;
  ruleId: string | null;
  ruleError?: string;
}
