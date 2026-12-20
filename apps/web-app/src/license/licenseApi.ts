import { send, type ApiConfig } from '../api';
import type { License } from '../apiTypes';
import { parseLicense } from './licenseModel';

export interface LicenseApi {
  saveKey(key: string): Promise<License | null>;
}

export function licenseApi(config: ApiConfig): LicenseApi {
  const url = `${config.apiUrl}/v1/admin/license`;
  return {
    saveKey: async (key) => {
      const body = await send<{ license?: unknown }>(config, url, { key }, 'PUT');
      return parseLicense(body.license);
    },
  };
}
