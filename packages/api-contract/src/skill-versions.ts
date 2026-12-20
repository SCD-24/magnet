import { z } from 'zod';

export const SkillVersionOrigin = z.enum(['user', 'agent_proposal', 'rollback', 'reset']);
export type SkillVersionOrigin = z.infer<typeof SkillVersionOrigin>;

export const SkillVersion = z.object({
  version: z.number().int().positive(),
  name: z.string().nullable(),
  description: z.string().nullable(),
  instructions: z.string(),
  origin: SkillVersionOrigin,
  created_at: z.string(),
});
export type SkillVersion = z.infer<typeof SkillVersion>;

export const SkillVersionList = z.object({ versions: z.array(SkillVersion) });
export type SkillVersionList = z.infer<typeof SkillVersionList>;

export const SkillRollbackRequest = z.object({ version: z.number().int().positive() }).strict();
export type SkillRollbackRequest = z.infer<typeof SkillRollbackRequest>;
