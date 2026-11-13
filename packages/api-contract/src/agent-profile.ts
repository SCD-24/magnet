import { z } from 'zod';
import { Zod3Int } from './errors.js';

/** Longest agent title (the definition's `name`), in characters. */
export const AGENT_TITLE_MAX = 80;
/** Longest agent instructions text, in characters. */
export const AGENT_INSTRUCTIONS_MAX = 32768;

/**
 * Fields of PATCH /v1/agents/{id}: the optional profile fields plus `expected_version`. Send only
 * what changes; `description` may be empty to clear it, `title` and `instructions` may not.
 * Not strict on its own so callers can `extend` it; {@link UpdateAgentProfile} is the request.
 */
export const UpdateAgentProfileFields = z.object({
  expected_version: Zod3Int.min(1),
  title: z.string().min(1).max(AGENT_TITLE_MAX).optional(),
  description: z.string().optional(),
  instructions: z.string().min(1).max(AGENT_INSTRUCTIONS_MAX).optional(),
});

/** Request body of PATCH /v1/agents/{id}: strict, with at least one field besides `expected_version`. */
export const UpdateAgentProfile = UpdateAgentProfileFields.strict().refine(
  (v) => v.title !== undefined || v.description !== undefined || v.instructions !== undefined,
  { error: 'at least one of title, description, instructions is required' },
);
/** Inferred type of {@link UpdateAgentProfile}. */
export type UpdateAgentProfile = z.infer<typeof UpdateAgentProfile>;
