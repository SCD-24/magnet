import {
  AgentPin,
  AgentPins,
  CreatePin,
  PatchPin,
  PutEmbeddingSetting,
  PutRetrieval,
  RetrievalStatus,
} from '@magnet/api-contract/retrieval';
import { ApiError, send, type ApiConfig } from '../api';

export type { AgentPin, AgentPins, CreatePin, PutEmbeddingSetting, RetrievalStatus };

/** Calls of the knowledge API (`/v1/me/retrieval` and `/v1/agents/:id/pins`). Failures reject with an ApiError. */
export interface KnowledgeApi {
  /** The user's retrieval status; null when the feature is off (404). */
  getRetrieval(): Promise<RetrievalStatus | null>;
  /** Replaces the embedding setting at its stored version; 409 when it changed. */
  putRetrieval(setting: PutEmbeddingSetting, version: number): Promise<RetrievalStatus>;
  /** The agent's pins; null when the feature is off (404). */
  listPins(agentId: string): Promise<AgentPins | null>;
  /** Pins a shared file by path, or a typed-in text with its title. */
  createPin(agentId: string, body: CreatePin): Promise<AgentPin>;
  /** Sets whether a pin counts as trusted. */
  setPinTrusted(agentId: string, pinId: string, trusted: boolean): Promise<AgentPin>;
  /** Re-reads the pin's source file into its snapshot. */
  refreshPin(agentId: string, pinId: string): Promise<AgentPin>;
  /** Removes a pin. */
  deletePin(agentId: string, pinId: string): Promise<void>;
}

/** Runs a read and answers null when the server reports 404, which means the feature is off. */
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

/**
 * Builds the knowledge client; responses are validated against the contract schemas.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
export function knowledgeApi(config: ApiConfig): KnowledgeApi {
  const retrieval = `${config.apiUrl}/v1/me/retrieval`;
  const pins = (agentId: string): string => pinsUrl(config, agentId);
  const pin = (agentId: string, pinId: string): string =>
    `${pinsUrl(config, agentId)}/${encodeURIComponent(pinId)}`;
  return {
    getRetrieval: () => orOff(send(config, retrieval).then((r) => RetrievalStatus.parse(r))),
    putRetrieval: async (setting, version) => {
      const body = PutRetrieval.parse({ setting, version });
      return RetrievalStatus.parse(await send(config, retrieval, body, 'PUT'));
    },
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
