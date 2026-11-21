import { DevStandardsDoc } from '@magnet/api-contract/dev-standards';
import { DevSettingsView, PutDevSettingsBody } from '@magnet/api-contract/dev-settings';
import { z } from 'zod';
import { ApiError, send, type ApiConfig } from '../api';

/** Calls of the development settings API. Failures reject with an ApiError. */
export interface DevelopmentApi {
  /** The user's effective settings; null when this deployment has the feature off. */
  get(): Promise<DevSettingsView | null>;
  /** Writes the user's settings; a loosening change without step-up rejects with 'step_up_required'. */
  put(body: PutDevSettingsBody): Promise<DevSettingsView>;
  /** The effective settings of one agent. */
  getAgent(agentId: string): Promise<DevSettingsView>;
  /** Writes one agent's settings. */
  putAgent(agentId: string, body: PutDevSettingsBody): Promise<DevSettingsView>;
  /** The user's standards document; `{}` when nothing is set. */
  getStandards(): Promise<DevStandardsDoc>;
  /** Stores the user's standards document and answers it. */
  putStandards(doc: DevStandardsDoc): Promise<DevStandardsDoc>;
  /** One agent's standards override document. */
  getAgentStandards(agentId: string): Promise<DevStandardsDoc>;
  /** Stores one agent's standards override and answers it. */
  putAgentStandards(agentId: string, doc: DevStandardsDoc): Promise<DevStandardsDoc>;
}

const StandardsAnswer = z.object({ doc: DevStandardsDoc });

/** The user's and one agent's development URLs. */
function paths(config: ApiConfig) {
  return {
    me: `${config.apiUrl}/v1/me/development`,
    agent: (id: string): string =>
      `${config.apiUrl}/v1/agents/${encodeURIComponent(id)}/development`,
  };
}

/** The settings calls of the client. */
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

/** The standards calls of the client. */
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

/**
 * Builds the development settings client; answers are validated against the contract schema.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
export function developmentApi(config: ApiConfig): DevelopmentApi {
  return { ...settingsCalls(config), ...standardsCalls(config) };
}
