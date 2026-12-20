import { z } from 'zod';
import {
  SKILL_DESCRIPTION_MAX,
  SKILL_DESCRIPTION_MIN,
  SKILL_INSTRUCTIONS_MAX,
  SKILL_INSTRUCTIONS_MIN,
  SKILL_NAME_MAX,
  SKILL_NAME_MIN,
} from './skills.js';

export const SkillProposalKind = z.enum(['new', 'update']);
export type SkillProposalKind = z.infer<typeof SkillProposalKind>;

export const SkillProposalStatus = z.enum(['pending', 'accepted', 'rejected']);
export type SkillProposalStatus = z.infer<typeof SkillProposalStatus>;

export const SkillProposalListStatus = z.enum(['pending', 'all']);
export type SkillProposalListStatus = z.infer<typeof SkillProposalListStatus>;

export const SkillProposalCurrent = z.object({
  instructions: z.string(),
  name: z.string(),
  description: z.string(),
});
export type SkillProposalCurrent = z.infer<typeof SkillProposalCurrent>;

export const SkillProposal = z.object({
  id: z.string(),
  agent_id: z.string(),
  agent_name: z.string().optional(),
  task_id: z.string(),
  key: z.string(),
  kind: SkillProposalKind,
  name: z.string(),
  description: z.string(),
  instructions: z.string(),
  base_hash: z.string().nullable(),
  from_outside_content: z.boolean(),
  status: SkillProposalStatus,
  created_at: z.string(),
  current: SkillProposalCurrent.nullable(),
});
export type SkillProposal = z.infer<typeof SkillProposal>;

export const SkillProposalList = z.object({ proposals: z.array(SkillProposal) });
export type SkillProposalList = z.infer<typeof SkillProposalList>;

export const SkillProposalAccept = z
  .object({
    name: z.string().min(SKILL_NAME_MIN).max(SKILL_NAME_MAX).optional(),
    description: z.string().min(SKILL_DESCRIPTION_MIN).max(SKILL_DESCRIPTION_MAX).optional(),
    instructions: z.string().min(SKILL_INSTRUCTIONS_MIN).max(SKILL_INSTRUCTIONS_MAX).optional(),
  })
  .strict();
export type SkillProposalAccept = z.infer<typeof SkillProposalAccept>;

export const ReviewSummary = z.object({ pending_count: z.number().int().nonnegative() });
export type ReviewSummary = z.infer<typeof ReviewSummary>;
