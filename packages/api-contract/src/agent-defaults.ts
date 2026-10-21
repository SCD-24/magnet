import type { AgentToolGrant } from './agent-tools.js';
import { DEFAULT_AGENT_TOOLS } from './first-party-tools.js';

/** Default instructions for a general-purpose assistant agent. */
export const DEFAULT_INSTRUCTIONS = 'You are a helpful assistant. Answer concisely and accurately.';

/** Provider and model id used when no model is given and the catalogue offers no default. */
export const DEFAULT_MODEL = { provider: 'anthropic', id: 'claude-sonnet-4-5' } as const;

/** Display name (spec `name`) of the agent created automatically for a new user. */
export const FIRST_AGENT_TITLE = 'Assistant';

/** Suffix of the first agent's handle: `<username>-agent`. */
export const FIRST_AGENT_HANDLE_SUFFIX = 'agent';

/** Inputs of {@link buildDefaultAgentSpec}. */
export interface DefaultAgentSpecInput {
  /** Agent name (the handle for seeded agents, the title for created ones). */
  name: string;
  /** Instructions; defaults to {@link DEFAULT_INSTRUCTIONS}. */
  instructions?: string | undefined;
  /** Model pin; omitted from the spec when undefined. */
  model?: { provider: string; id: string } | undefined;
  /** Short description; omitted from the spec when undefined or empty. */
  description?: string | undefined;
}

/**
 * The agent definition spec shared by the seed CLI and the automatic first agent. It starts with
 * the first-party tools (DEFAULT_AGENT_TOOLS).
 */
export interface DefaultAgentSpec {
  name: string;
  description?: string;
  instructions: string;
  model?: { provider: string; id: string };
  tools: AgentToolGrant[];
}

/**
 * Build the definition spec of a plain assistant agent. The registry validates it again.
 * @param input - name and optional instructions, model and description.
 * @returns the spec, without keys whose value is unset.
 */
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
