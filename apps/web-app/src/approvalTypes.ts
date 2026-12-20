export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'consumed';

export interface ApprovalAction {
  toolRef: string;
  destination: string;
  arguments: Record<string, unknown>;
}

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
  convertible?: boolean;
  notConvertibleReason?: string;
  origin?: ApprovalOrigin[] | null;
  runId?: string | null;
  destinationGate?: boolean;
  sub_agent?: { id: string; name: string } | null;
  prStage?: PrStage | null;
  prAskOnce?: boolean;
}

export type PrStage = 'open_pr' | 'merge_pr';

export type PrAnswer = 'ask' | 'auto';

export interface ApprovalOrigin {
  host: string;
  firstSeen?: string;
  via?: string;
}

export interface ApprovalsPage {
  approvals: Approval[];
  nextAfter: string | null;
}

export interface ApprovalsQuery {
  threadId?: string;
  status?: ApprovalStatus;
  after?: string;
  limit?: number;
}

export interface DecisionInput {
  approve: boolean;
  actionHash: string;
  alwaysAllow?: boolean;
  scope?: DecisionScope;
  prAnswer?: PrAnswer;
}

export type DecisionScope = 'once' | 'run';

export interface DecisionResult {
  approved: boolean;
  ruleId: string | null;
  ruleError?: string;
}
