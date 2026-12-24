import {
  AgentPin,
  AgentPins,
  CreatePin,
  ListEmbeddingModelsResponse,
  PatchPin,
  PutEmbeddingSetting,
  PutRetrieval,
  RetrievalStatus,
  type EmbeddingModelOption,
} from '@magnet/api-contract/retrieval';
import { ApiError, send, type ApiConfig } from '../api';

export type {
  AgentPin,
  AgentPins,
  CreatePin,
  EmbeddingModelOption,
  ListEmbeddingModelsResponse,
  PutEmbeddingSetting,
  RetrievalStatus,
};

export interface KnowledgeApi {
  getRetrieval(): Promise<RetrievalStatus | null>;
  putRetrieval(setting: PutEmbeddingSetting, version: number): Promise<RetrievalStatus>;
  listEmbeddingModels(): Promise<ListEmbeddingModelsResponse>;
  listPins(agentId: string): Promise<AgentPins | null>;
  createPin(agentId: string, body: CreatePin): Promise<AgentPin>;
  setPinTrusted(agentId: string, pinId: string, trusted: boolean): Promise<AgentPin>;
  refreshPin(agentId: string, pinId: string): Promise<AgentPin>;
  deletePin(agentId: string, pinId: string): Promise<void>;
}

async function orOff<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (error instanceof ApiError && error.code === 'not_found') return null;
    throw error;
  }
}

function pinsUrl(config: ApiConfig, agentId: string): string {
  return `${config.apiUrl}/v1/agents/${encodeURIComponent(agentId)}/pins`;
}

export function knowledgeApi(config: ApiConfig): KnowledgeApi {
  const retrieval = `${config.apiUrl}/v1/me/retrieval`;
  const embeddingModels = `${config.apiUrl}/v1/embedding-models`;
  const pins = (agentId: string): string => pinsUrl(config, agentId);
  const pin = (agentId: string, pinId: string): string =>
    `${pinsUrl(config, agentId)}/${encodeURIComponent(pinId)}`;
  return {
    getRetrieval: () => orOff(send(config, retrieval).then((r) => RetrievalStatus.parse(r))),
    putRetrieval: async (setting, version) => {
      const body = PutRetrieval.parse({ setting, version });
      return RetrievalStatus.parse(await send(config, retrieval, body, 'PUT'));
    },
    listEmbeddingModels: async () =>
      ListEmbeddingModelsResponse.parse(await send(config, embeddingModels)),
    listPins: (agentId) => orOff(send(config, pins(agentId)).then((r) => AgentPins.parse(r))),
    createPin: async (agentId, body) =>
      AgentPin.parse(await send(config, pins(agentId), CreatePin.parse(body))),
    setPinTrusted: async (agentId, pinId, trusted) => {
      const body = PatchPin.parse({ trusted });
      return AgentPin.parse(await send(config, pin(agentId, pinId), body, 'PATCH'));
    },
    refreshPin: async (agentId, pinId) =>
      AgentPin.parse(await send(config, `${pin(agentId, pinId)}/refresh`, undefined, 'POST')),
    deletePin: async (agentId, pinId) => {
      await send<void>(config, pin(agentId, pinId), undefined, 'DELETE');
    },
  };
}
