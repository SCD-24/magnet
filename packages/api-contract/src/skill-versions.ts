import { z } from 'zod';

/** How a saved skill version came to be. */
export const SkillVersionOrigin = z.enum(['user', 'agent_proposal', 'rollback', 'reset']);
/** Inferred type of {@link SkillVersionOrigin}. */
export type SkillVersionOrigin = z.infer<typeof SkillVersionOrigin>;

/** One saved version of one skill, as `GET /v1/me/skills/:key/versions` returns it. */
export const SkillVersion = z.object({
  version: z.number().int().positive(),
  name: z.string().nullable(),
  description: z.string().nullable(),
  instructions: z.string(),
  origin: SkillVersionOrigin,
  created_at: z.string(),
});
/** Inferred type of {@link SkillVersion}. */
export type SkillVersion = z.infer<typeof SkillVersion>;

/** 200 body of `GET /v1/me/skills/:key/versions`: every version, newest first. */
export const SkillVersionList = z.object({ versions: z.array(SkillVersion) });
/** Inferred type of {@link SkillVersionList}. */
export type SkillVersionList = z.infer<typeof SkillVersionList>;

/** Body of `POST /v1/me/skills/:key/rollback`: the version whose texts become the head. Strict. */
export const SkillRollbackRequest = z.object({ version: z.number().int().positive() }).strict();
/** Inferred type of {@link SkillRollbackRequest}. */
export type SkillRollbackRequest = z.infer<typeof SkillRollbackRequest>;
