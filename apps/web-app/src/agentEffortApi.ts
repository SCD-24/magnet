import { Agent as ContractAgent, SetAgentEffort, type AgentEffort } from '@magnet/api-contract';
import { send, type Agent, type ApiConfig } from './api';
import { asConflict } from './agentsApi';

/** The agent effort call; optional on the Api client so partial fakes need no effort client. */
export interface AgentEffortApi {
  /**
   * Sets the agent's reasoning effort, or clears it with null (PUT /v1/agents/:id/effort), and
   * returns the agent as saved. The body omits `effort` when unset, so replace the cached agent
   * rather than merge it. Rejects with a {@link ProfileConflictError} on 409 `version_conflict` and
   * with an ApiError whose reason is `effort_unsupported` (422) when the model has no effort
   * setting.
   */
  putAgentEffort(
    agentId: string,
    effort: AgentEffort | null,
    expectedVersion: number,
  ): Promise<Agent>;
}

async function putEffort(
  config: ApiConfig,
  agentId: string,
  effort: AgentEffort | null,
  expectedVersion: number,
): Promise<Agent> {
  const request = SetAgentEffort.parse({ effort, expected_version: expectedVersion });
  const url = `${config.apiUrl}/v1/agents/${encodeURIComponent(agentId)}/effort`;
  try {
    return ContractAgent.parse(await send<unknown>(config, url, request, 'PUT'));
  } catch (err) {
    throw asConflict(err);
  }
}

/**
 * Creates the agent effort client.
 * @param config - base URLs and token getter.
 * @returns the effort client.
 */
export function agentEffortApi(config: ApiConfig): AgentEffortApi {
  return {
    putAgentEffort: (agentId, effort, version) => putEffort(config, agentId, effort, version),
  };
}
