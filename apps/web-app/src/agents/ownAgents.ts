import type { Agent } from '../api';
import { formatHandle } from '../chat/handle';

/** Where one of the caller's own agents is right now. */
export type OwnState = 'active' | 'hidden' | 'archived';

/** One of the caller's own agents with the place it is in. */
export interface OwnAgent {
  agent: Agent;
  state: OwnState;
}

/** Message shown when the handle belongs to someone else, or to nobody the client knows. */
export const TAKEN_BY_OTHER = 'That handle is already taken. Choose another one.';

/**
 * The caller's own agents: active ones (hidden from the sidebar or not) and archived ones.
 * @param agents - the active agents.
 * @param archived - the archived agents.
 * @param hiddenIds - ids hidden from the sidebar.
 * @returns every own agent with its state.
 */
export function ownAgentsOf(
  agents: readonly Agent[],
  archived: readonly Agent[],
  hiddenIds: ReadonlySet<string>,
): OwnAgent[] {
  return [
    ...agents.map((agent): OwnAgent => ({
      agent,
      state: hiddenIds.has(agent.id) ? 'hidden' : 'active',
    })),
    ...archived.map((agent): OwnAgent => ({ agent, state: 'archived' })),
  ];
}

function bare(handle: string): string {
  return handle.replace(/^@+/, '').toLowerCase();
}

/**
 * The own agent that has a handle.
 * @param own - the caller's own agents.
 * @param handle - the typed handle, with or without @.
 * @returns the match, or undefined when the handle is not one of the caller's.
 */
export function findOwn(own: readonly OwnAgent[], handle: string): OwnAgent | undefined {
  return own.find((entry) => bare(entry.agent.handle) === bare(handle));
}

/**
 * Why an own agent's handle cannot be used again.
 * @param entry - the own agent.
 * @returns the message for the handle field.
 */
export function ownMessage(entry: OwnAgent): string {
  const handle = formatHandle(entry.agent.handle);
  if (entry.state === 'archived') return `${handle} is one of your archived agents.`;
  if (entry.state === 'hidden') return `${handle} is one of your agents, hidden from the sidebar.`;
  return `${handle} is already one of your agents.`;
}
