import { send, type Agent, type ApiConfig } from './api';

/** Role template of a new agent. */
export type NewAgentRole = 'coordinator' | 'dev' | 'design' | 'qa' | 'pm' | 'custom';

/** Body of POST /v1/agents; provider and model go together or are both omitted. */
export interface CreateAgentInput {
  handle: string;
  title?: string;
  role: NewAgentRole;
  provider?: string;
  model?: string;
}

/** Agent creation call. */
export interface AgentsApi {
  /** Rejects with an ApiError whose reason is `handle_taken` (409) when the handle is in use. */
  createAgent(input: CreateAgentInput): Promise<Agent>;
}

/**
 * Creates the agent creation client.
 * @param config - base URLs and token getter.
 * @returns the agents client.
 */
export function agentsApi(config: ApiConfig): AgentsApi {
  return { createAgent: (input) => send<Agent>(config, `${config.apiUrl}/v1/agents`, input) };
}
