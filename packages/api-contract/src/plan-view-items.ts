/**
 * The items of one plan as the Plan view routes answer them: a task, a check, a review, a finding,
 * a note and the model usage. plan-view.ts builds the plan detail on these and re-exports them.
 */
import { z } from 'zod';
import {
  PLAN_COMPLEXITIES,
  PLAN_DECISION_KINDS,
  PLAN_FINDING_SEVERITIES,
  PLAN_REVIEW_VERDICTS,
  PLAN_TASK_STATUSES,
} from './plan.js';

/** A count: an integer of zero or more. */
const Count = z.number().int().min(0);

/** One task of a plan. */
export const PlanTaskView = z.object({
  id: z.string(),
  wave: z.number().int(),
  title: z.string(),
  brief: z.string(),
  files: z.array(z.string()),
  shared_files: z.array(z.string()),
  complexity: z.enum(PLAN_COMPLEXITIES),
  done_when: z.string(),
  status: z.enum(PLAN_TASK_STATUSES),
  block_reason: z.string().nullable(),
  branch: z.string().nullable(),
  verify_failures: Count,
});
/** Inferred type of {@link PlanTaskView}. */
export type PlanTaskView = z.infer<typeof PlanTaskView>;

/** One check that ran on a plan; `source` says whether the agent or the runtime ran it. */
export const PlanCheckView = z.object({
  id: z.string(),
  scope: z.enum(['wave', 'plan']),
  wave: z.number().int().nullable(),
  commit_sha: z.string(),
  command: z.string(),
  exit_code: z.number().int(),
  summary: z.string(),
  source: z.enum(['self', 'runtime']),
  at: z.string(),
});
/** Inferred type of {@link PlanCheckView}. */
export type PlanCheckView = z.infer<typeof PlanCheckView>;

/** Statuses of a review. */
export const PLAN_REVIEW_STATUSES = ['requested', 'running', 'recorded', 'failed'] as const;

/** One review of a plan. */
export const PlanReviewView = z.object({
  id: z.string(),
  commit_sha: z.string(),
  base_sha: z.string(),
  context: z.string(),
  status: z.enum(PLAN_REVIEW_STATUSES),
  verdict: z.enum(PLAN_REVIEW_VERDICTS).nullable(),
  summary: z.string().nullable(),
  created_at: z.string(),
  recorded_at: z.string().nullable(),
});
/** Inferred type of {@link PlanReviewView}. */
export type PlanReviewView = z.infer<typeof PlanReviewView>;

/** Statuses of a finding. */
export const PLAN_FINDING_STATUSES = ['open', 'resolved', 'fix_task'] as const;

/** One review finding of a plan. */
export const PlanFindingView = z.object({
  id: z.string(),
  review_id: z.string(),
  severity: z.enum(PLAN_FINDING_SEVERITIES),
  file: z.string().nullable(),
  line: z.number().int().nullable(),
  text: z.string(),
  status: z.enum(PLAN_FINDING_STATUSES),
  resolution_reason: z.string().nullable(),
  fix_task_id: z.string().nullable(),
  ack_required: z.boolean(),
  acked_at: z.string().nullable(),
});
/** Inferred type of {@link PlanFindingView}. */
export type PlanFindingView = z.infer<typeof PlanFindingView>;

/** One note or recorded decision of a plan. */
export const PlanNoteView = z.object({
  id: z.string(),
  kind: z.string(),
  decision_kind: z.enum(PLAN_DECISION_KINDS).nullable(),
  text: z.string(),
  at: z.string(),
});
/** Inferred type of {@link PlanNoteView}. */
export type PlanNoteView = z.infer<typeof PlanNoteView>;

/** The model usage the work on a plan spent. */
export const PlanUsage = z.object({
  rounds: Count,
  input_tokens: Count,
  output_tokens: Count,
  cache_read_tokens: Count,
  cache_write_tokens: Count,
});
/** Inferred type of {@link PlanUsage}. */
export type PlanUsage = z.infer<typeof PlanUsage>;
