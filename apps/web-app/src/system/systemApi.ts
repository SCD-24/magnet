import { SystemGuidanceList, SystemGuidanceSection } from '@magnet/api-contract/system-guidance';
import { send, type ApiConfig } from '../api';

export type GuidanceItem = SystemGuidanceSection;

export interface SystemApi {
  listGuidance(): Promise<GuidanceItem[]>;
  saveGuidance(key: string, text: string): Promise<GuidanceItem>;
  resetGuidance(key: string): Promise<void>;
}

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
