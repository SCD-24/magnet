import { z } from 'zod';
import {
  SKILL_DESCRIPTION_MAX,
  SKILL_DESCRIPTION_MIN,
  SKILL_INSTRUCTIONS_MAX,
  SKILL_INSTRUCTIONS_MIN,
  SKILL_NAME_MAX,
  SKILL_NAME_MIN,
} from './skills.js';

/** Whether a proposal drafts a new skill or a change to an existing one. */
export const SkillProposalKind = z.enum(['new', 'update']);
/** Inferred type of {@link SkillProposalKind}. */
export type SkillProposalKind = z.infer<typeof SkillProposalKind>;

/** Lifecycle of a proposal: the user accepts or rejects a pending one. */
export const SkillProposalStatus = z.enum(['pending', 'accepted', 'rejected']);
/** Inferred type of {@link SkillProposalStatus}. */
export type SkillProposalStatus = z.infer<typeof SkillProposalStatus>;

/** The `status` query of `GET /v1/me/skill-proposals`; `pending` when omitted. */
export const SkillProposalListStatus = z.enum(['pending', 'all']);
/** Inferred type of {@link SkillProposalListStatus}. */
export type SkillProposalListStatus = z.infer<typeof SkillProposalListStatus>;

/** The approved texts of the proposal's skill now, for the diff. */
export const SkillProposalCurrent = z.object({
  instructions: z.string(),
  name: z.string(),
  description: z.string(),
});
/** Inferred type of {@link SkillProposalCurrent}. */
export type SkillProposalCurrent = z.infer<typeof SkillProposalCurrent>;

/**
 * One proposal an agent filed, as the review routes return it. `current` is null when the key
 * has no skill now (a new skill, or an updated one that was deleted).
 */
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
/** Inferred type of {@link SkillProposal}. */
export type SkillProposal = z.infer<typeof SkillProposal>;

/** 200 body of `GET /v1/me/skill-proposals`: newest first. */
export const SkillProposalList = z.object({ proposals: z.array(SkillProposal) });
/** Inferred type of {@link SkillProposalList}. */
export type SkillProposalList = z.infer<typeof SkillProposalList>;

/**
 * Body of `POST /v1/me/skill-proposals/:id/accept`: the user's edited texts, each optional (the
 * proposal's text is used for an omitted one), with the caps of a skill. Strict.
 */
export const SkillProposalAccept = z
  .object({
    name: z.string().min(SKILL_NAME_MIN).max(SKILL_NAME_MAX).optional(),
    description: z.string().min(SKILL_DESCRIPTION_MIN).max(SKILL_DESCRIPTION_MAX).optional(),
    instructions: z.string().min(SKILL_INSTRUCTIONS_MIN).max(SKILL_INSTRUCTIONS_MAX).optional(),
  })
  .strict();
/** Inferred type of {@link SkillProposalAccept}. */
export type SkillProposalAccept = z.infer<typeof SkillProposalAccept>;

/** 200 body of `GET /v1/me/review/summary`. */
export const ReviewSummary = z.object({ pending_count: z.number().int().nonnegative() });
/** Inferred type of {@link ReviewSummary}. */
export type ReviewSummary = z.infer<typeof ReviewSummary>;
