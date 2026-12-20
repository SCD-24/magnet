import type { Agent } from '../api';

export const DEFAULT_MODEL = 'Default model';

export type ModelFamily = 'grok' | 'claude' | 'gpt' | 'gemini' | 'local';

const FAMILIES: readonly Exclude<ModelFamily, 'local'>[] = ['grok', 'claude', 'gpt', 'gemini'];

export function modelLabel(agent: Pick<Agent, 'model_id'>): string {
  return agent.model_id ?? DEFAULT_MODEL;
}

export function modelFamily(agent: Pick<Agent, 'model_id'>): ModelFamily {
  const id = agent.model_id?.toLowerCase() ?? '';
  return FAMILIES.find((family) => id.includes(family)) ?? 'local';
}
