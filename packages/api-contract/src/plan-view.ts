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

export const PLAN_LIST_MAX = 50;
export const PLAN_THREAD_IDS_MAX = 5;
export const PLAN_VIEW_MAX_CHECKS = 50;
export const PLAN_VERSION_MAX = 64;
export const PLAN_URL_MAX = 500;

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

export const PlanNeeds = z.enum([
  'answer',
  'approval',
  'acknowledgement',
  'checks',
  'gate_ack',
  'pr_blocked',
  'standards',
]);
export type PlanNeeds = z.infer<typeof PlanNeeds>;

const Count = z.number().int().min(0);
const ThreadIds = z.array(z.string()).max(PLAN_THREAD_IDS_MAX);
const Version = z.string().min(1).max(PLAN_VERSION_MAX);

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
export type PlanListItem = z.infer<typeof PlanListItem>;

export const PlanList = z.object({ plans: z.array(PlanListItem).max(PLAN_LIST_MAX) });
export type PlanList = z.infer<typeof PlanList>;

const PlanMapView = z.object({ text: z.string(), updated_at: z.string(), tainted: z.boolean() });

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
export type PlanDetail = z.infer<typeof PlanDetail>;

export const ApprovePlanBody = z.object({ version: Version }).strict();
export type ApprovePlanBody = z.infer<typeof ApprovePlanBody>;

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
export type ClearPlanRiskBody = z.infer<typeof ClearPlanRiskBody>;

export const PLAN_USER_ERROR_CODES = [
  'plan_not_found',
  'plan_finding_unknown',
  'plan_not_open',
  'plan_not_waiting',
  'plan_changed',
  'plan_invalid',
] as const;
export type PlanUserErrorCode = (typeof PLAN_USER_ERROR_CODES)[number];
