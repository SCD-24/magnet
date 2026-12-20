import { z } from 'zod';
import { DEV_ROLES, GATE_CLAUSE_IDS, GATE_VIEW_STATES } from './plan-gate.js';

export const GATE_VIEW_MAX_CLAUSES = GATE_CLAUSE_IDS.length;
export const GATE_CLAUSE_DETAIL_MAX = 300;
export const GATE_CHECK_FILES_MAX = 50;
export const GATE_CHECK_FILE_MAX = 300;
export const PR_BLOCKED_REASON_MAX = 300;

const Sha = z.string().regex(/^[0-9a-f]{40}$/);

export const GateClauseView = z.object({
  id: z.enum(GATE_CLAUSE_IDS),
  ok: z.boolean(),
  detail: z.string().max(GATE_CLAUSE_DETAIL_MAX),
  off: z.boolean().optional(),
});
export type GateClauseView = z.infer<typeof GateClauseView>;

export const PlanGateView = z.object({
  commit_sha: z.string(),
  state: z.enum(GATE_VIEW_STATES),
  required: z.boolean(),
  remote_base_sha: z.string().nullable(),
  clauses: z.array(GateClauseView).max(GATE_VIEW_MAX_CLAUSES),
  check_files: z.array(z.string().max(GATE_CHECK_FILE_MAX)).max(GATE_CHECK_FILES_MAX),
  computed_at: z.string(),
  acked_at: z.string().nullable(),
  reduced: z.boolean().optional(),
});
export type PlanGateView = z.infer<typeof PlanGateView>;

export const DevGateView = z.object({ require_gate: z.boolean(), force_with_lease: z.boolean() });
export type DevGateView = z.infer<typeof DevGateView>;

export const PrBlockedView = z.object({
  role: z.enum(DEV_ROLES),
  reason: z.string().max(PR_BLOCKED_REASON_MAX),
  at: z.string(),
});
export type PrBlockedView = z.infer<typeof PrBlockedView>;

export const AckGateBody = z.object({ commit: Sha }).strict();
export type AckGateBody = z.infer<typeof AckGateBody>;

export const SetDevGateBody = z
  .object({ require_gate: z.boolean().optional(), force_with_lease: z.boolean().optional() })
  .strict()
  .refine((body) => body.require_gate !== undefined || body.force_with_lease !== undefined, {
    error: 'name require_gate or force_with_lease',
  });
export type SetDevGateBody = z.infer<typeof SetDevGateBody>;

export const PrApprovalSettings = z.object({
  open_pr: z.enum(['ask', 'auto']).nullable(),
  merge_pr: z.literal('ask').nullable(),
});
export type PrApprovalSettings = z.infer<typeof PrApprovalSettings>;

export const PutPrApprovalBody = z
  .object({
    open_pr: z.enum(['ask', 'auto']).nullable().optional(),
    merge_pr: z.literal('ask').nullable().optional(),
  })
  .strict()
  .refine((body) => body.open_pr !== undefined || body.merge_pr !== undefined, {
    error: 'name open_pr or merge_pr',
  });
export type PutPrApprovalBody = z.infer<typeof PutPrApprovalBody>;

export const GATE_USER_ERROR_CODES = [
  'plan_not_found',
  'gate_not_waiting',
  'gate_changed',
  'step_up_required',
] as const;
export type GateUserErrorCode = (typeof GATE_USER_ERROR_CODES)[number];
