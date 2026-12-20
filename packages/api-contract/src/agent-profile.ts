import { z } from 'zod';
import { HandleInput } from './agent-create.js';
import { Zod3Int } from './errors.js';

export const AGENT_TITLE_MAX = 80;
export const AGENT_INSTRUCTIONS_MAX = 32768;

export const UpdateAgentProfileFields = z.object({
  expected_version: Zod3Int.min(1),
  title: z.string().min(1).max(AGENT_TITLE_MAX).optional(),
  description: z.string().optional(),
  instructions: z.string().min(1).max(AGENT_INSTRUCTIONS_MAX).optional(),
});

export const UpdateAgentProfile = UpdateAgentProfileFields.strict().refine(
  (v) => v.title !== undefined || v.description !== undefined || v.instructions !== undefined,
  { error: 'at least one of title, description, instructions is required' },
);
export type UpdateAgentProfile = z.infer<typeof UpdateAgentProfile>;

export const RenameAgentHandle = z.object({ handle: HandleInput }).strict();
export type RenameAgentHandle = z.infer<typeof RenameAgentHandle>;
