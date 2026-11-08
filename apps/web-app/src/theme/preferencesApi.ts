import { PutUserPreferences, UserPreferences, type Theme } from '@magnet/api-contract';
import { send, type ApiConfig } from '../api';

/** Calls of the preferences API (`/v1/me/preferences`). Failures reject with an ApiError. */
export interface PreferencesApi {
  /** The user's stored theme. */
  get(): Promise<Theme>;
  /** Stores the theme; resolves with the saved theme. */
  put(theme: Theme): Promise<Theme>;
}

/**
 * Builds the preferences client; responses are validated against the contract schema.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
export function preferencesApi(config: ApiConfig): PreferencesApi {
  const url = `${config.apiUrl}/v1/me/preferences`;
  return {
    get: async () => UserPreferences.parse(await send(config, url)).theme,
    put: async (theme) =>
      UserPreferences.parse(await send(config, url, PutUserPreferences.parse({ theme }), 'PUT'))
        .theme,
  };
}
