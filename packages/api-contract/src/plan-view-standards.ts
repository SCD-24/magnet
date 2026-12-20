import { z } from 'zod';
import { MergedStandards, STANDARD_GROUPS } from './dev-standards.js';

export const PLAN_STANDARDS_LOOSENS_MAX = 40;

const GROUP_IDS = STANDARD_GROUPS.map((group) => group.id) as [
  (typeof STANDARD_GROUPS)[number]['id'],
  ...(typeof STANDARD_GROUPS)[number]['id'][],
];

const PlanStandardsLoosen = z.object({
  group: z.enum(GROUP_IDS),
  key: z.string(),
  user_value: z.union([z.number(), z.string(), z.boolean()]).nullable(),
  repo_value: z.union([z.number(), z.string(), z.boolean()]),
});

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
export type PlanStandardsView = z.infer<typeof PlanStandardsView>;
