import { AGENT_INSTRUCTIONS_MAX, AGENT_TITLE_MAX } from '@magnet/api-contract';
import type { Agent } from '../api';
import type { ProfilePatch } from '../agentsApi';

export { AGENT_INSTRUCTIONS_MAX, AGENT_TITLE_MAX };

/** Editable profile fields as the user typed them. */
export interface ProfileDraft {
  title: string;
  description: string;
  instructions: string;
}

/** Field names of a draft. */
export type ProfileField = keyof ProfileDraft;

/** Validation message per invalid field. */
export type ProfileErrors = Partial<Record<'title' | 'instructions', string>>;

/**
 * The draft that shows an agent as it is saved.
 * @param agent - the agent.
 * @returns its title, description and instructions, empty when absent.
 */
export function draftOf(agent: Agent): ProfileDraft {
  return {
    title: agent.title ?? '',
    description: agent.description ?? '',
    instructions: agent.instructions ?? '',
  };
}

/**
 * Whether the backend sent instructions; older backends omit them.
 * @param agent - the agent.
 * @returns true when instructions can be shown and edited.
 */
export function hasInstructions(agent: Agent): boolean {
  return agent.instructions !== undefined;
}

/**
 * The fields of a draft that differ from the agent. The title and description are compared trimmed.
 * @param draft - what the user typed.
 * @param base - the agent as last saved.
 * @returns the changed fields, ready to send; empty when nothing changed.
 */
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

/**
 * Validates a draft against the API's limits.
 * @param draft - what the user typed.
 * @param withInstructions - false for an older backend without instructions (not validated).
 * @returns a message for each invalid field; empty when valid.
 */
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
