import {
  AgentSetupState,
  PutAgentSetup,
  SaveSetupBody,
  SetupItem,
  SetupList,
  SetupPreview,
} from '@magnet/api-contract/setups';
import { send, withQuery, type ApiConfig } from '../api';

export type { AgentSetupState, SaveSetupBody, SetupItem, SetupPreview };

/** Calls of the setups API (`/v1/me/setups` and `/v1/agents/:id/setup`). Failures reject with an ApiError. */
export interface SetupsApi {
  /** The built-in setups, then the user's saved ones. */
  listSetups(): Promise<SetupItem[]>;
  /** Saves a setup from an agent's current tools, skills and sub-agent setting; 409 `setup_limit`. */
  saveSetup(body: SaveSetupBody): Promise<SetupItem>;
  /** Deletes one of the user's saved setups. */
  deleteSetup(key: string): Promise<void>;
  /** The agent's setup; `key` null means General. */
  getAgentSetup(agentId: string): Promise<AgentSetupState>;
  /** What applying setup `key` to the agent would change. */
  previewSetup(agentId: string, key: string): Promise<SetupPreview>;
  /** Applies setup `key` at the agent's definition version; 409 when the agent changed. */
  applySetup(agentId: string, key: string, expectedVersion: number): Promise<AgentSetupState>;
  /** Removes the agent's setup at its definition version; 409 when the agent changed. */
  removeSetup(agentId: string, expectedVersion: number): Promise<AgentSetupState>;
}

/**
 * Builds the setups client; responses are validated against the contract schemas.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
export function setupsApi(config: ApiConfig): SetupsApi {
  const base = `${config.apiUrl}/v1/me/setups`;
  const agent = (agentId: string): string =>
    `${config.apiUrl}/v1/agents/${encodeURIComponent(agentId)}/setup`;
  return {
    listSetups: async () => SetupList.parse(await send(config, base)).setups,
    saveSetup: async (body) => SetupItem.parse(await send(config, base, SaveSetupBody.parse(body))),
    deleteSetup: async (key) => {
      await send<void>(config, `${base}/${encodeURIComponent(key)}`, undefined, 'DELETE');
    },
    getAgentSetup: async (agentId) => AgentSetupState.parse(await send(config, agent(agentId))),
    previewSetup: async (agentId, key) =>
      SetupPreview.parse(await send(config, withQuery(`${agent(agentId)}/preview`, { key }))),
    applySetup: async (agentId, key, expectedVersion) => {
      const body = PutAgentSetup.parse({ key, expected_version: expectedVersion });
      return AgentSetupState.parse(await send(config, agent(agentId), body, 'PUT'));
    },
    removeSetup: async (agentId, expectedVersion) => {
      const url = withQuery(agent(agentId), { expected_version: expectedVersion });
      return AgentSetupState.parse(await send(config, url, undefined, 'DELETE'));
    },
  };
}
