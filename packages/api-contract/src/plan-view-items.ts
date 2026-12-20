import { z } from 'zod';
import {
  PLAN_COMPLEXITIES,
  PLAN_DECISION_KINDS,
  PLAN_FINDING_SEVERITIES,
  PLAN_REVIEW_VERDICTS,
  PLAN_TASK_STATUSES,
} from './plan.js';

const Count = z.number().int().min(0);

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
export type PlanTaskView = z.infer<typeof PlanTaskView>;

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
export type PlanCheckView = z.infer<typeof PlanCheckView>;

export const PLAN_REVIEW_STATUSES = ['requested', 'running', 'recorded', 'failed'] as const;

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
export type PlanReviewView = z.infer<typeof PlanReviewView>;

export const PLAN_FINDING_STATUSES = ['open', 'resolved', 'fix_task'] as const;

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
export type PlanFindingView = z.infer<typeof PlanFindingView>;

export const PlanNoteView = z.object({
  id: z.string(),
  kind: z.string(),
  decision_kind: z.enum(PLAN_DECISION_KINDS).nullable(),
  text: z.string(),
  at: z.string(),
});
export type PlanNoteView = z.infer<typeof PlanNoteView>;

export const PlanUsage = z.object({
  rounds: Count,
  input_tokens: Count,
  output_tokens: Count,
  cache_read_tokens: Count,
  cache_write_tokens: Count,
});
export type PlanUsage = z.infer<typeof PlanUsage>;
