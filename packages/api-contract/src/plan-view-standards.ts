import { z } from 'zod';
import { MergedStandards, STANDARD_GROUPS } from './dev-standards.js';

/** Most loosening entries one repo standards file lists. */
export const PLAN_STANDARDS_LOOSENS_MAX = 40;

const GROUP_IDS = STANDARD_GROUPS.map((group) => group.id) as [
  (typeof STANDARD_GROUPS)[number]['id'],
  ...(typeof STANDARD_GROUPS)[number]['id'][],
];

/** One repo value that waits for the user: the user's value (null when none) and the repo's. */
const PlanStandardsLoosen = z.object({
  group: z.enum(GROUP_IDS),
  key: z.string(),
  user_value: z.union([z.number(), z.string(), z.boolean()]).nullable(),
  repo_value: z.union([z.number(), z.string(), z.boolean()]),
});

/** The standards part of the Plan view: the merged set and the state of the repo's file. */
export const PlanStandardsView = z.object({
  merged: MergedStandards.nullable(),
  repo: z
    .object({
      sha256: z.string(),
      state: z.enum(['applied', 'pending', 'rejected']),
      loosens: z.array(PlanStandardsLoosen).max(PLAN_STANDARDS_LOOSENS_MAX),
      updated_at: z.string(),
    })
    .nullable(),
});
/** Inferred type of {@link PlanStandardsView}. */
export type PlanStandardsView = z.infer<typeof PlanStandardsView>;
