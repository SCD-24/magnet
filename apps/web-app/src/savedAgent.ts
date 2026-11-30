import type { Agent } from './api';

/**
 * An agent the server returned laid over the held one. Fields only the held copy has stay, but
 * `effort` does not: the server omits it when unset, so a missing one means it was cleared.
 * @param held - the app's copy.
 * @param saved - the agent as the server returned it.
 * @returns the agent to keep.
 */
export function savedOver(held: Agent, saved: Agent): Agent {
  return { ...held, effort: undefined, ...saved };
}
