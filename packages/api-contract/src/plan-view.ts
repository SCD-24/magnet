/**
 * The Plan view contract: the shapes the Plan view routes answer and the web app parses, the
 * bodies those routes take and the error codes they answer with. It is a package entry of its own
 * (`@magnet/api-contract/plan-view`) and builds on the plan contract only; the item schemas live in
 * plan-view-items.ts and are re-exported here.
 */
import { z } from 'zod';
import {
  PLAN_MAX_FINDINGS,
  PLAN_MAX_NOTES,
  PLAN_MAX_REVIEWS,
  PLAN_MAX_TASKS,
  PLAN_RISK_FLAGS,
  PLAN_SHIP_MODES,
  PLAN_STATUSES,
} from './plan.js';
import {
  PlanCheckView,
  PlanFindingView,
  PlanNoteView,
  PlanReviewView,
  PlanTaskView,
  PlanUsage,
} from './plan-view-items.js';
import { PlanChecksView } from './plan-view-checks.js';
import { PlanPrView } from './plan-view-pr.js';
import { PlanStandardsView } from './plan-view-standards.js';
import { DevGateView, PlanGateView, PrBlockedView } from './plan-view-gate.js';

export * from './plan-view-checks.js';
export * from './plan-view-gate.js';
export * from './plan-view-items.js';
export * from './plan-view-pr.js';

/** Most plans one list answer holds. */
export const PLAN_LIST_MAX = 50;
/** Most thread ids one plan names. */
export const PLAN_THREAD_IDS_MAX = 5;
/** Most checks one plan detail holds. */
export const PLAN_VIEW_MAX_CHECKS = 50;
/** Longest plan version a body may name. */
export const PLAN_VERSION_MAX = 64;
/** Longest pull-request URL httpsUrl accepts. */
export const PLAN_URL_MAX = 500;

/**
 * The input as an https URL that is safe to show as a link: no credentials, no whitespace. Pure.
 * The server checks a pull-request URL with it before it answers, and the web app again before it
 * renders the link.
 * @param value - any value.
 * @returns the input when it is a string of at most PLAN_URL_MAX characters with no whitespace that
 *   parses as a URL with protocol 'https:' and no username or password; else null.
 */
export function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > PLAN_URL_MAX || /\s/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  return value;
}

/**
 * What a plan waits for from the user. 'standards' is a plan whose repo standards file waits for
 * the user's decision; the Platform API computes it for plan detail only, never for a row of the
 * plans list.
 */
export const PlanNeeds = z.enum([
  'answer',
  'approval',
  'acknowledgement',
  'checks',
  'gate_ack',
  'pr_blocked',
  'standards',
]);
/** Inferred type of {@link PlanNeeds}. */
export type PlanNeeds = z.infer<typeof PlanNeeds>;

const Count = z.number().int().min(0);
const ThreadIds = z.array(z.string()).max(PLAN_THREAD_IDS_MAX);
const Version = z.string().min(1).max(PLAN_VERSION_MAX);

/** One plan as the Plan view lists it. */
export const PlanListItem = z.object({
  id: z.string(),
  agent_id: z.string(),
  repo_label: z.string(),
  status: z.enum(PLAN_STATUSES),
  needs: PlanNeeds.nullable(),
  stalled: z.boolean().nullable(),
  question: z.string().nullable(),
  tasks_total: Count,
  tasks_done: Count,
  thread_ids: ThreadIds,
  updated_at: z.string(),
});
/** Inferred type of {@link PlanListItem}. */
export type PlanListItem = z.infer<typeof PlanListItem>;

/** The plans the caller may see. */
export const PlanList = z.object({ plans: z.array(PlanListItem).max(PLAN_LIST_MAX) });
/** Inferred type of {@link PlanList}. */
export type PlanList = z.infer<typeof PlanList>;

/** The repository map of a plan's repository. */
const PlanMapView = z.object({ text: z.string(), updated_at: z.string(), tainted: z.boolean() });

/** One plan in full, as the Plan view shows it. `pr_url` is null unless httpsUrl accepts it. */
export const PlanDetail = z.object({
  id: z.string(),
  agent_id: z.string(),
  repo_key: z.string(),
  repo_label: z.string(),
  status: z.enum(PLAN_STATUSES),
  status_reason: z.string().nullable(),
  question: z.string().nullable(),
  request: z.string(),
  goal: z.string(),
  out_of_scope: z.string(),
  assumptions: z.string(),
  impact: z.string(),
  base_ref: z.string().nullable(),
  base_sha: z.string().nullable(),
  branch: z.string().nullable(),
  risk: z.object({
    deletes_data: z.boolean(),
    changes_public_contract: z.boolean(),
    changes_stored_format: z.boolean(),
  }),
  approval_required: z.boolean(),
  approved_at: z.string().nullable(),
  ship_mode: z.enum(PLAN_SHIP_MODES).nullable(),
  pr_url: z
    .string()
    .refine((value) => httpsUrl(value) !== null, { error: 'pr_url must be an https URL' })
    .nullable(),
  pr_number: z.number().int().nullable(),
  pushed_sha: z.string().nullable(),
  tainted: z.boolean(),
  version: z.string(),
  needs: PlanNeeds.nullable(),
  stalled: z.boolean().nullable(),
  thread_ids: ThreadIds,
  created_at: z.string(),
  updated_at: z.string(),
  tasks: z.array(PlanTaskView).max(PLAN_MAX_TASKS),
  checks: z.array(PlanCheckView).max(PLAN_VIEW_MAX_CHECKS),
  reviews: z.array(PlanReviewView).max(PLAN_MAX_REVIEWS),
  findings: z.array(PlanFindingView).max(PLAN_MAX_FINDINGS),
  notes: z.array(PlanNoteView).max(PLAN_MAX_NOTES),
  map: PlanMapView.nullable(),
  usage: PlanUsage,
  check_setup: PlanChecksView.optional(),
  gate: PlanGateView.nullable().optional(),
  dev_gate: DevGateView.optional(),
  pr_blocked: PrBlockedView.nullable().optional(),
  pr: PlanPrView.nullable().optional(),
  standards: PlanStandardsView.nullable().optional(),
});
/** Inferred type of {@link PlanDetail}. */
export type PlanDetail = z.infer<typeof PlanDetail>;

/** Body that approves a risky plan at the version the user saw. */
export const ApprovePlanBody = z.object({ version: Version }).strict();
/** Inferred type of {@link ApprovePlanBody}. */
export type ApprovePlanBody = z.infer<typeof ApprovePlanBody>;

/** Body that clears risk flags of a plan at the version the user saw. */
export const ClearPlanRiskBody = z
  .object({
    flags: z
      .array(z.enum(PLAN_RISK_FLAGS))
      .min(1)
      .max(PLAN_RISK_FLAGS.length)
      .refine((flags) => new Set(flags).size === flags.length, { error: 'flags must be distinct' }),
    version: Version,
  })
  .strict();
/** Inferred type of {@link ClearPlanRiskBody}. */
export type ClearPlanRiskBody = z.infer<typeof ClearPlanRiskBody>;

/** Error codes the Plan view routes answer with. */
export const PLAN_USER_ERROR_CODES = [
  'plan_not_found',
  'plan_finding_unknown',
  'plan_not_open',
  'plan_not_waiting',
  'plan_changed',
  'plan_invalid',
] as const;
export type PlanUserErrorCode = (typeof PLAN_USER_ERROR_CODES)[number];
