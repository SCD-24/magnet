import { AGENT_INSTRUCTIONS_MAX, AGENT_TITLE_MAX } from '@magnet/api-contract';
import type { Agent } from '../api';
import type { ProfilePatch } from '../agentsApi';

export { AGENT_INSTRUCTIONS_MAX, AGENT_TITLE_MAX };

export interface ProfileDraft {
  title: string;
  description: string;
  instructions: string;
}

export type ProfileField = keyof ProfileDraft;

export type ProfileErrors = Partial<Record<'title' | 'instructions', string>>;

export function draftOf(agent: Agent): ProfileDraft {
  return {
    title: agent.title ?? '',
    description: agent.description ?? '',
    instructions: agent.instructions ?? '',
  };
}

export function hasInstructions(agent: Agent): boolean {
  return agent.instructions !== undefined;
}

export function changedFields(draft: ProfileDraft, base: Agent): ProfilePatch {
  const saved = draftOf(base);
  const patch: ProfilePatch = {};
  const title = draft.title.trim();
  const description = draft.description.trim();
  if (title !== saved.title) patch.title = title;
  if (description !== saved.description) patch.description = description;
  if (hasInstructions(base) && draft.instructions !== saved.instructions) {
    patch.instructions = draft.instructions;
  }
  return patch;
}

export function validateDraft(draft: ProfileDraft, withInstructions = true): ProfileErrors {
  const errors: ProfileErrors = {};
  const title = draft.title.trim();
  if (title === '') errors.title = 'Title is required';
  else if (title.length > AGENT_TITLE_MAX) {
    errors.title = `Title can be at most ${AGENT_TITLE_MAX} characters`;
  }
  if (!withInstructions) return errors;
  if (draft.instructions.trim() === '') errors.instructions = "Instructions can't be empty";
  else if (draft.instructions.length > AGENT_INSTRUCTIONS_MAX) {
    errors.instructions = `Instructions can be at most ${AGENT_INSTRUCTIONS_MAX.toLocaleString('en-US')} characters`;
  }
  return errors;
}
