import {
  PutToolDefault,
  ToolCatalogEntry,
  ToolCatalogList,
} from '@magnet/api-contract/tool-catalog';
import { send, type ApiConfig } from '../api';

/** One first-party tool as the API returns it. */
export type ToolItem = ToolCatalogEntry;

/** Calls of the tool-defaults API (`/v1/me/tools`). Failures reject with an ApiError. */
export interface ToolsApi {
  /** Every tool with the user's effective choice. */
  listTools(): Promise<ToolItem[]>;
  /** Sets whether new agents get the tool; resolves with the saved tool. */
  setIncluded(id: string, includeInNewAgents: boolean): Promise<ToolItem>;
  /** Drops the user's choice so the tool follows its default again (idempotent). */
  resetTool(id: string): Promise<void>;
}

/**
 * Builds the tool-defaults client; responses are validated against the contract schemas.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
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
