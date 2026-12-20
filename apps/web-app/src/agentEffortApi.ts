import { Agent as ContractAgent, SetAgentEffort, type AgentEffort } from '@magnet/api-contract';
import { send, type Agent, type ApiConfig } from './api';
import { asConflict } from './agentsApi';

export interface AgentEffortApi {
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

export function agentEffortApi(config: ApiConfig): AgentEffortApi {
  return {
    putAgentEffort: (agentId, effort, version) => putEffort(config, agentId, effort, version),
  };
}
