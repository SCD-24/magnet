import { AgentMemory, CreateAgentMemory, ListAgentMemoriesResponse } from '@magnet/api-contract';
import { send, withQuery, type ApiConfig } from '../api';

export interface AgentMemoriesQuery {
  limit?: number;
  pageToken?: string;
}

export interface AgentMemoryApi {
  list(agentId: string, query?: AgentMemoriesQuery): Promise<ListAgentMemoriesResponse>;
  create(agentId: string, memory: CreateAgentMemory): Promise<AgentMemory>;
  remove(agentId: string, memoryId: string): Promise<void>;
}

export function agentMemoryApi(config: ApiConfig): AgentMemoryApi {
  const url = (agentId: string): string =>
    `${config.apiUrl}/v1/agents/${encodeURIComponent(agentId)}/memories`;
  return {
    list: async (agentId, query = {}) =>
      ListAgentMemoriesResponse.parse(await send(config, withQuery(url(agentId), query))),
    create: async (agentId, memory) =>
      AgentMemory.parse(await send(config, url(agentId), CreateAgentMemory.parse(memory))),
    remove: async (agentId, memoryId) => {
      const target = `${url(agentId)}/${encodeURIComponent(memoryId)}`;
      await send<void>(config, target, undefined, 'DELETE');
    },
  };
}
