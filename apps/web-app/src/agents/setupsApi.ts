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

export interface SetupsApi {
  listSetups(): Promise<SetupItem[]>;
  saveSetup(body: SaveSetupBody): Promise<SetupItem>;
  deleteSetup(key: string): Promise<void>;
  getAgentSetup(agentId: string): Promise<AgentSetupState>;
  previewSetup(agentId: string, key: string): Promise<SetupPreview>;
  applySetup(agentId: string, key: string, expectedVersion: number): Promise<AgentSetupState>;
  removeSetup(agentId: string, expectedVersion: number): Promise<AgentSetupState>;
}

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
