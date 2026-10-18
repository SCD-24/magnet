import { AgentDetail, AgentUsage } from '@magnet/api-contract';
import { send, type Agent, type AgentBootstrapStatus, type ApiConfig } from './api';

/** Result of POST /v1/agents:bootstrap (an error response when it could not run). */
export interface BootstrapResult {
  status: AgentBootstrapStatus;
  agentId: string | null;
}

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
  /** Retries creating the user's first agent; a no-op once they have one. */
  bootstrapAgent(): Promise<BootstrapResult>;
  /** The agent with the model it would run on now (`effective_model`, null when unknown). */
  getAgentDetail(agentId: string): Promise<AgentDetail>;
  /** Tokens and cost by model over the last 30 days (the server's default window). */
  getAgentUsage(agentId: string): Promise<AgentUsage>;
  /** Permanently deletes an archived agent and its data; 409 `not_archived` otherwise. */
  deleteAgentPermanently(agentId: string): Promise<void>;
}

function agentUrl(base: string, agentId: string, suffix = ''): string {
  return `${base}/v1/agents/${encodeURIComponent(agentId)}${suffix}`;
}

/**
 * Creates the agent creation client.
 * @param config - base URLs and token getter.
 * @returns the agents client.
 */
export function agentsApi(config: ApiConfig): AgentsApi {
  const base = config.apiUrl;
  return {
    createAgent: (input) => send<Agent>(config, `${base}/v1/agents`, input),
    bootstrapAgent: () => send<BootstrapResult>(config, `${base}/v1/agents:bootstrap`, {}),
    getAgentDetail: async (agentId) =>
      AgentDetail.parse(await send<unknown>(config, agentUrl(base, agentId))),
    getAgentUsage: async (agentId) =>
      AgentUsage.parse(await send<unknown>(config, agentUrl(base, agentId, '/usage'))),
    deleteAgentPermanently: async (agentId) => {
      await send<unknown>(config, agentUrl(base, agentId, '/permanent'), undefined, 'DELETE');
    },
  };
}
