export const GATE_CLAUSE_IDS = [
  'tasks',
  'checks',
  'review',
  'findings',
  'secrets',
  'base',
  'approval',
  'check_files',
] as const;
export type GateClauseId = (typeof GATE_CLAUSE_IDS)[number];

export const GATE_STATES = ['passed', 'failed', 'needs_ack'] as const;
export type GateState = (typeof GATE_STATES)[number];

export const GATE_VIEW_STATES = [...GATE_STATES, 'stale'] as const;
export type GateViewState = (typeof GATE_VIEW_STATES)[number];

export const DEV_ROLES = ['open_pr', 'merge_pr'] as const;
export type DevRole = (typeof DEV_ROLES)[number];

export const PR_APPROVAL_VALUES = ['ask', 'auto'] as const;
export type PrApprovalValue = (typeof PR_APPROVAL_VALUES)[number];
