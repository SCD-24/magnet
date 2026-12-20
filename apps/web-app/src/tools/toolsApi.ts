import {
  PutToolDefault,
  ToolCatalogEntry,
  ToolCatalogList,
} from '@magnet/api-contract/tool-catalog';
import { send, type ApiConfig } from '../api';

export type ToolItem = ToolCatalogEntry;

export interface ToolsApi {
  listTools(): Promise<ToolItem[]>;
  setIncluded(id: string, includeInNewAgents: boolean): Promise<ToolItem>;
  resetTool(id: string): Promise<void>;
}

export function toolsApi(config: ApiConfig): ToolsApi {
  const base = `${config.apiUrl}/v1/me/tools`;
  const url = (id: string): string => `${base}/${encodeURIComponent(id)}`;
  return {
    listTools: async () => ToolCatalogList.parse(await send(config, base)).tools,
    setIncluded: async (id, includeInNewAgents) =>
      ToolCatalogEntry.parse(
        await send(config, url(id), PutToolDefault.parse({ includeInNewAgents }), 'PUT'),
      ),
    resetTool: async (id) => {
      await send<void>(config, url(id), undefined, 'DELETE');
    },
  };
}
