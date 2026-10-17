import type { Agent } from '../api';

/** Label shown when an agent has no pinned model. */
export const DEFAULT_MODEL = 'Default model';

/** Model families that have a colour token (--model-<family>). */
export type ModelFamily = 'grok' | 'claude' | 'gpt' | 'gemini' | 'local';

const FAMILIES: readonly Exclude<ModelFamily, 'local'>[] = ['grok', 'claude', 'gpt', 'gemini'];

/**
 * The model badge text for an agent: its pinned model id, or the default label.
 * @param agent - the agent (only model_id is read).
 * @returns the label.
 */
export function modelLabel(agent: Pick<Agent, 'model_id'>): string {
  return agent.model_id ?? DEFAULT_MODEL;
}

/**
 * The colour family of a model id, matched on its name. Anything unrecognised, including no
 * pinned model, is 'local'.
 * @param agent - the agent (only model_id is read).
 * @returns the family.
 */
export function modelFamily(agent: Pick<Agent, 'model_id'>): ModelFamily {
  const id = agent.model_id?.toLowerCase() ?? '';
  return FAMILIES.find((family) => id.includes(family)) ?? 'local';
}
