/**
 * The pull-request part of the Plan view: what the lead reported of a plan's pull request, the
 * follow-up of that plan, the per-user follow-up settings and the body the user sets them with.
 * plan-view.ts builds the plan detail on these and re-exports them.
 */
import { z } from 'zod';
import {
  FOLLOW_UP_DAYS_MAX,
  PLAN_CI_STATES,
  PLAN_PR_STATES,
  PLAN_PR_SUMMARY_MAX,
} from './plan-after-pr.js';

const FollowUpDays = z.number().int().min(1).max(FOLLOW_UP_DAYS_MAX);

/** The follow-up of one plan: whether it runs and when it ends. */
export const PlanFollowUpView = z.object({ enabled: z.boolean(), ends_at: z.string().nullable() });
/** Inferred type of {@link PlanFollowUpView}. */
export type PlanFollowUpView = z.infer<typeof PlanFollowUpView>;

/** The pull request of one plan as the lead last reported it. */
export const PlanPrView = z.object({
  state: z.enum(PLAN_PR_STATES).nullable(),
  ci_state: z.enum(PLAN_CI_STATES).nullable(),
  head_sha: z.string().nullable(),
  summary: z.string().max(PLAN_PR_SUMMARY_MAX),
  checked_at: z.string().nullable(),
  follow_up: PlanFollowUpView.nullable(),
});
/** Inferred type of {@link PlanPrView}. */
export type PlanPrView = z.infer<typeof PlanPrView>;

/** The follow-up settings of one user. */
export const DevUserSettings = z.object({
  follow_up: z.boolean(),
  follow_up_days: FollowUpDays,
});
/** Inferred type of {@link DevUserSettings}. */
export type DevUserSettings = z.infer<typeof DevUserSettings>;

/** Body that sets the follow-up settings: either field, at least one. */
export const PutDevUserSettingsBody = z
  .object({ follow_up: z.boolean().optional(), follow_up_days: FollowUpDays.optional() })
  .strict()
  .refine((body) => body.follow_up !== undefined || body.follow_up_days !== undefined, {
    error: 'set follow_up or follow_up_days',
  });
/** Inferred type of {@link PutDevUserSettingsBody}. */
export type PutDevUserSettingsBody = z.infer<typeof PutDevUserSettingsBody>;
