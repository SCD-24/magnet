import { DevSettingsView, PutDevSettingsBody } from '@magnet/api-contract/dev-settings';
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
}

/**
 * Builds the development settings client; answers are validated against the contract schema.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
export function developmentApi(config: ApiConfig): DevelopmentApi {
  const me = `${config.apiUrl}/v1/me/development`;
  const agent = (id: string): string =>
    `${config.apiUrl}/v1/agents/${encodeURIComponent(id)}/development`;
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
