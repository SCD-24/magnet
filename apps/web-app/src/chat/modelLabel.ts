import type { Agent } from '../api';

/** Label shown when an agent has no pinned model. */
export const DEFAULT_MODEL = 'Default model';

/**
 * The model badge text for an agent: its pinned model id, or the default label.
 * @param agent - the agent (only model_id is read).
 * @returns the label.
 */
export function modelLabel(agent: Pick<Agent, 'model_id'>): string {
  return agent.model_id ?? DEFAULT_MODEL;
}
