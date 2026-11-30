import { AgentMemory, CreateAgentMemory, ListAgentMemoriesResponse } from '@magnet/api-contract';
import { send, withQuery, type ApiConfig } from '../api';

/** Paging options of GET /v1/agents/:id/memories. */
export interface AgentMemoriesQuery {
  /** Page size; the server caps it at AGENT_MEMORY_MAX_PAGE_SIZE. */
  limit?: number;
  /** `nextPageToken` of the previous page. */
  pageToken?: string;
}

/** The private memories of one of the user's agents. Failures reject with an ApiError. */
export interface AgentMemoryApi {
  /** One page, newest first. */
  list(agentId: string, query?: AgentMemoriesQuery): Promise<ListAgentMemoriesResponse>;
  /**
   * Adds a memory. Rejects with a ZodError, without calling the API, for a body that breaks the
   * contract, and with an ApiError whose reason is `memory_limit_reached` (409) at the cap.
   */
  create(agentId: string, memory: CreateAgentMemory): Promise<AgentMemory>;
  /** Deletes a memory; an ApiError with code 'not_found' when it is already gone. */
  remove(agentId: string, memoryId: string): Promise<void>;
}

/**
 * Creates the agent memory client; responses are validated against the contract schemas.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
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
