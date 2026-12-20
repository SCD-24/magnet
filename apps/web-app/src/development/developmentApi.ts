import { DevStandardsDoc } from '@magnet/api-contract/dev-standards';
import { DevSettingsView, PutDevSettingsBody } from '@magnet/api-contract/dev-settings';
import { z } from 'zod';
import { ApiError, send, type ApiConfig } from '../api';

export interface DevelopmentApi {
  get(): Promise<DevSettingsView | null>;
  put(body: PutDevSettingsBody): Promise<DevSettingsView>;
  getAgent(agentId: string): Promise<DevSettingsView>;
  putAgent(agentId: string, body: PutDevSettingsBody): Promise<DevSettingsView>;
  getStandards(): Promise<DevStandardsDoc>;
  putStandards(doc: DevStandardsDoc): Promise<DevStandardsDoc>;
  getAgentStandards(agentId: string): Promise<DevStandardsDoc>;
  putAgentStandards(agentId: string, doc: DevStandardsDoc): Promise<DevStandardsDoc>;
}

const StandardsAnswer = z.object({ doc: DevStandardsDoc });

function paths(config: ApiConfig) {
  return {
    me: `${config.apiUrl}/v1/me/development`,
    agent: (id: string): string =>
      `${config.apiUrl}/v1/agents/${encodeURIComponent(id)}/development`,
  };
}

function settingsCalls(
  config: ApiConfig,
): Pick<DevelopmentApi, 'get' | 'put' | 'getAgent' | 'putAgent'> {
  const { me, agent } = paths(config);
  const write = async (url: string, body: PutDevSettingsBody): Promise<DevSettingsView> =>
    DevSettingsView.parse(await send(config, url, PutDevSettingsBody.parse(body), 'PUT'));
  return {
    get: async () => {
      try {
        return DevSettingsView.parse(await send(config, me));
      } catch (error) {
        if (error instanceof ApiError && error.code === 'not_found') return null;
        throw error;
      }
    },
    put: (body) => write(me, body),
    getAgent: async (id) => DevSettingsView.parse(await send(config, agent(id))),
    putAgent: (id, body) => write(agent(id), body),
  };
}

function standardsCalls(
  config: ApiConfig,
): Pick<
  DevelopmentApi,
  'getStandards' | 'putStandards' | 'getAgentStandards' | 'putAgentStandards'
> {
  const { me, agent } = paths(config);
  const readDoc = async (url: string): Promise<DevStandardsDoc> =>
    StandardsAnswer.parse(await send(config, url)).doc;
  const writeDoc = async (url: string, doc: DevStandardsDoc): Promise<DevStandardsDoc> =>
    StandardsAnswer.parse(await send(config, url, { doc: DevStandardsDoc.parse(doc) }, 'PUT')).doc;
  return {
    getStandards: () => readDoc(`${me}/standards`),
    putStandards: (doc) => writeDoc(`${me}/standards`, doc),
    getAgentStandards: (id) => readDoc(`${agent(id)}/standards`),
    putAgentStandards: (id, doc) => writeDoc(`${agent(id)}/standards`, doc),
  };
}

export function developmentApi(config: ApiConfig): DevelopmentApi {
  return { ...settingsCalls(config), ...standardsCalls(config) };
}
