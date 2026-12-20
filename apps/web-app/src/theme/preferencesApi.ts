import { PutUserPreferences, UserPreferences, type Theme } from '@magnet/api-contract';
import { send, type ApiConfig } from '../api';

export interface PreferencesApi {
  get(): Promise<Theme>;
  put(theme: Theme): Promise<Theme>;
}

export function preferencesApi(config: ApiConfig): PreferencesApi {
  const url = `${config.apiUrl}/v1/me/preferences`;
  return {
    get: async () => UserPreferences.parse(await send(config, url)).theme,
    put: async (theme) =>
      UserPreferences.parse(await send(config, url, PutUserPreferences.parse({ theme }), 'PUT'))
        .theme,
  };
}
