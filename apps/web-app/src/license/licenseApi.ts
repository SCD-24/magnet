import { send, type ApiConfig } from '../api';
import type { License } from '../apiTypes';
import { parseLicense } from './licenseModel';

/** The license call an administrator can make (#977 slice E); the admin client offers it. */
export interface LicenseApi {
  /**
   * PUT /v1/admin/license: saves the key on the server, which asks the license server for a lease. Resolves to the license as
   * the server now reports it (null when the answer has none). The key is never kept or logged
   * here. Failures reject with an ApiError whose `reason` is the server's code: `key_empty`,
   * `key_too_large`, `key_malformed`, `invalid_body`, `payload_too_large`, `key_from_environment`,
   * `internal_error`.
   */
  saveKey(key: string): Promise<License | null>;
}

/**
 * The license client against platform-api.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
export function licenseApi(config: ApiConfig): LicenseApi {
  const url = `${config.apiUrl}/v1/admin/license`;
  return {
    saveKey: async (key) => {
      const body = await send<{ license?: unknown }>(config, url, { key }, 'PUT');
      return parseLicense(body.license);
    },
  };
}
