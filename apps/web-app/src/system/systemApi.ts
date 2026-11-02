import { SystemGuidanceList, SystemGuidanceSection } from '@magnet/api-contract/system-guidance';
import { send, type ApiConfig } from '../api';

/** One guidance section as the API returns it (`text` is the effective text). */
export type GuidanceItem = SystemGuidanceSection;

/** Calls of the system-guidance API (`/v1/me/system-guidance`). Failures reject with an ApiError. */
export interface SystemApi {
  /** Every guidance section with its effective text. */
  listGuidance(): Promise<GuidanceItem[]>;
  /** Replaces the text of one section; resolves with the saved section. */
  saveGuidance(key: string, text: string): Promise<GuidanceItem>;
  /** Drops the user's text so the section is the default again (idempotent). */
  resetGuidance(key: string): Promise<void>;
}

/**
 * Builds the system-guidance client; responses are validated against the contract schemas.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
export function systemApi(config: ApiConfig): SystemApi {
  const base = `${config.apiUrl}/v1/me/system-guidance`;
  const url = (key: string): string => `${base}/${encodeURIComponent(key)}`;
  return {
    listGuidance: async () => SystemGuidanceList.parse(await send(config, base)).sections,
    saveGuidance: async (key, text) =>
      SystemGuidanceSection.parse(await send(config, url(key), { text }, 'PUT')),
    resetGuidance: async (key) => {
      await send<void>(config, url(key), undefined, 'DELETE');
    },
  };
}
