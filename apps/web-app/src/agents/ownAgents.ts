import type { Agent } from '../api';
import { formatHandle } from '../chat/handle';

export type OwnState = 'active' | 'hidden' | 'archived';

export interface OwnAgent {
  agent: Agent;
  state: OwnState;
}

export const TAKEN_BY_OTHER = 'That handle is already taken. Choose another one.';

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

export function findOwn(own: readonly OwnAgent[], handle: string): OwnAgent | undefined {
  return own.find((entry) => bare(entry.agent.handle) === bare(handle));
}

export function ownMessage(entry: OwnAgent): string {
  const handle = formatHandle(entry.agent.handle);
  if (entry.state === 'archived') return `${handle} is one of your archived agents.`;
  if (entry.state === 'hidden') return `${handle} is one of your agents, hidden from the sidebar.`;
  return `${handle} is already one of your agents.`;
}
