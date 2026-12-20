import { z } from 'zod';
import {
  FOLLOW_UP_DAYS_MAX,
  PLAN_CI_STATES,
  PLAN_PR_STATES,
  PLAN_PR_SUMMARY_MAX,
} from './plan-after-pr.js';

const FollowUpDays = z.number().int().min(1).max(FOLLOW_UP_DAYS_MAX);

export const PlanFollowUpView = z.object({ enabled: z.boolean(), ends_at: z.string().nullable() });
export type PlanFollowUpView = z.infer<typeof PlanFollowUpView>;

export const PlanPrView = z.object({
  state: z.enum(PLAN_PR_STATES).nullable(),
  ci_state: z.enum(PLAN_CI_STATES).nullable(),
  head_sha: z.string().nullable(),
  summary: z.string().max(PLAN_PR_SUMMARY_MAX),
  checked_at: z.string().nullable(),
  follow_up: PlanFollowUpView.nullable(),
});
export type PlanPrView = z.infer<typeof PlanPrView>;

export const DevUserSettings = z.object({
  follow_up: z.boolean(),
  follow_up_days: FollowUpDays,
});
export type DevUserSettings = z.infer<typeof DevUserSettings>;

export const PutDevUserSettingsBody = z
  .object({ follow_up: z.boolean().optional(), follow_up_days: FollowUpDays.optional() })
  .strict()
  .refine((body) => body.follow_up !== undefined || body.follow_up_days !== undefined, {
    error: 'set follow_up or follow_up_days',
  });
export type PutDevUserSettingsBody = z.infer<typeof PutDevUserSettingsBody>;
