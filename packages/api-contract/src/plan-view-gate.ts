/**
 * The gate part of the Plan view: the computed ship gate of a plan, the per-agent gate settings,
 * the pull-request approval settings, the bodies the user sets them with and the error codes those
 * routes answer with. plan-view.ts builds the plan detail on these and re-exports them.
 */
import { z } from 'zod';
import { DEV_ROLES, GATE_CLAUSE_IDS, GATE_VIEW_STATES } from './plan-gate.js';

/** Most clauses one gate holds. */
export const GATE_VIEW_MAX_CLAUSES = GATE_CLAUSE_IDS.length;
/** Longest clause detail the view shows. */
export const GATE_CLAUSE_DETAIL_MAX = 300;
/** Most check files one gate names. */
export const GATE_CHECK_FILES_MAX = 50;
/** Longest check file path the view shows. */
export const GATE_CHECK_FILE_MAX = 300;
/** Longest reason a blocked pull-request step names. */
export const PR_BLOCKED_REASON_MAX = 300;

const Sha = z.string().regex(/^[0-9a-f]{40}$/);

/** One clause of a computed gate. */
export const GateClauseView = z.object({
  id: z.enum(GATE_CLAUSE_IDS),
  ok: z.boolean(),
  detail: z.string().max(GATE_CLAUSE_DETAIL_MAX),
  /**
   * True when a setting switched the clause off, so it was not evaluated. Checks, findings, base,
   * check_files and review can be off; approval only for a risky plan of a user whose
   * plan_approval is 'never'. Tasks and secrets are never off. Absent in a previous-release answer.
   */
  off: z.boolean().optional(),
});
/** Inferred type of {@link GateClauseView}. */
export type GateClauseView = z.infer<typeof GateClauseView>;

/** The ship gate of one plan as the Plan view shows it. */
export const PlanGateView = z.object({
  commit_sha: z.string(),
  state: z.enum(GATE_VIEW_STATES),
  required: z.boolean(),
  remote_base_sha: z.string().nullable(),
  clauses: z.array(GateClauseView).max(GATE_VIEW_MAX_CLAUSES),
  check_files: z.array(z.string().max(GATE_CHECK_FILE_MAX)).max(GATE_CHECK_FILES_MAX),
  computed_at: z.string(),
  acked_at: z.string().nullable(),
  /** True when any clause is off; absent in a previous-release answer. */
  reduced: z.boolean().optional(),
});
/** Inferred type of {@link PlanGateView}. */
export type PlanGateView = z.infer<typeof PlanGateView>;

/** The per-agent gate settings. */
export const DevGateView = z.object({ require_gate: z.boolean(), force_with_lease: z.boolean() });
/** Inferred type of {@link DevGateView}. */
export type DevGateView = z.infer<typeof DevGateView>;

/** A pull-request step a plan could not take without the user. */
export const PrBlockedView = z.object({
  role: z.enum(DEV_ROLES),
  reason: z.string().max(PR_BLOCKED_REASON_MAX),
  at: z.string(),
});
/** Inferred type of {@link PrBlockedView}. */
export type PrBlockedView = z.infer<typeof PrBlockedView>;

/** Body that acknowledges the gate of the commit the user saw. */
export const AckGateBody = z.object({ commit: Sha }).strict();
/** Inferred type of {@link AckGateBody}. */
export type AckGateBody = z.infer<typeof AckGateBody>;

/** Body that changes the gate settings; at least one key. */
export const SetDevGateBody = z
  .object({ require_gate: z.boolean().optional(), force_with_lease: z.boolean().optional() })
  .strict()
  .refine((body) => body.require_gate !== undefined || body.force_with_lease !== undefined, {
    error: 'name require_gate or force_with_lease',
  });
/** Inferred type of {@link SetDevGateBody}. */
export type SetDevGateBody = z.infer<typeof SetDevGateBody>;

/** The pull-request approval settings; a merge has no `auto`. */
export const PrApprovalSettings = z.object({
  open_pr: z.enum(['ask', 'auto']).nullable(),
  merge_pr: z.literal('ask').nullable(),
});
/** Inferred type of {@link PrApprovalSettings}. */
export type PrApprovalSettings = z.infer<typeof PrApprovalSettings>;

/** Body that sets either approval or puts it back to unset (null); at least one key. */
export const PutPrApprovalBody = z
  .object({
    open_pr: z.enum(['ask', 'auto']).nullable().optional(),
    merge_pr: z.literal('ask').nullable().optional(),
  })
  .strict()
  .refine((body) => body.open_pr !== undefined || body.merge_pr !== undefined, {
    error: 'name open_pr or merge_pr',
  });
/** Inferred type of {@link PutPrApprovalBody}. */
export type PutPrApprovalBody = z.infer<typeof PutPrApprovalBody>;

/** Error codes the gate routes answer with. */
export const GATE_USER_ERROR_CODES = [
  'plan_not_found',
  'gate_not_waiting',
  'gate_changed',
  'step_up_required',
] as const;
export type GateUserErrorCode = (typeof GATE_USER_ERROR_CODES)[number];
