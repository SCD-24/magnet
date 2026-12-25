import type { AgentToolGrant } from './agent-tools.js';
import { DEFAULT_AGENT_TOOLS } from './first-party-tools.js';

export const DEFAULT_INSTRUCTIONS =
  'You are a helpful assistant. Answer concisely and accurately, verify facts from sources ' +
  'before stating them, avoid filler, and reuse existing files rather than creating redundant ' +
  'copies.';

export const DEFAULT_MODEL = { provider: 'anthropic', id: 'claude-sonnet-4-5' } as const;

export const FIRST_AGENT_TITLE = 'Assistant';

export const FIRST_AGENT_HANDLE_SUFFIX = 'agent';

export interface DefaultAgentSpecInput {
  name: string;
  instructions?: string | undefined;
  model?: { provider: string; id: string } | undefined;
  description?: string | undefined;
}

export interface DefaultAgentSpec {
  name: string;
  description?: string;
  instructions: string;
  model?: { provider: string; id: string };
  tools: AgentToolGrant[];
}

export function buildDefaultAgentSpec(input: DefaultAgentSpecInput): DefaultAgentSpec {
  const { name, instructions, model, description } = input;
  return {
    name,
    ...(description === undefined || description === '' ? {} : { description }),
    instructions: instructions ?? DEFAULT_INSTRUCTIONS,
    ...(model === undefined ? {} : { model }),
    tools: DEFAULT_AGENT_TOOLS.map((t) => ({ ...t, actions: [...t.actions] })),
  };
}
