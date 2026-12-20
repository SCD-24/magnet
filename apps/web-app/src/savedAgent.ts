import type { Agent } from './api';

export function savedOver(held: Agent, saved: Agent): Agent {
  return { ...held, effort: undefined, ...saved };
}
