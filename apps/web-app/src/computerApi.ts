import {
  COMPUTER_STREAM_BEARER_PROTOCOL,
  ComputerControlResponse,
  ComputerSettings,
  ComputerSettingsSaved,
  ComputerStatus,
  ComputerViewTicket,
  type ComputerControlRequest,
  type PutComputerSettings,
} from '@magnet/api-contract';
import { send, type ApiConfig } from './api';
import type { RenewResult } from './auth';

/** Subprotocol noVNC offers; the gateway selects it over the bearer one. */
const BINARY_PROTOCOL = 'binary';

/** Calls of the computer API (`/v1/agents/{id}/computer`). Failures reject with an ApiError. */
export interface ComputerApi {
  /** What the viewer sees of the agent's computer. Never wakes it. */
  getComputerStatus(agentId: string): Promise<ComputerStatus>;
  /** Wakes the computer if needed and issues a single-use, 60 s stream ticket. */
  createViewTicket(agentId: string): Promise<ComputerViewTicket>;
  /**
   * Takes the input lock from the agent or hands it back, guarded by the `lock_version` the caller
   * saw. A stale version rejects with a 409 ApiError whose `body.current` holds the lock now.
   */
  setControl(agentId: string, request: ComputerControlRequest): Promise<ComputerControlResponse>;
  /** Where the agent's computer runs: the shared VM or one of its own, and the /shared mount. */
  getComputerSettings(agentId: string): Promise<ComputerSettings>;
  /**
   * Saves the placement, guarded by the `version` the caller saw. A stale version rejects with a
   * 409 ApiError whose `body.settings` holds the settings now stored.
   */
  putComputerSettings(
    agentId: string,
    request: PutComputerSettings,
  ): Promise<ComputerSettingsSaved>;
  /**
   * Deletes the agent's own computer once its settings no longer use it. Resolves also when there
   * was none; rejects with a 409 ApiError while the agent uses it again and a 503 while busy.
   */
  deleteOwnComputer(agentId: string): Promise<void>;
}

/** Everything the Computer tab needs to read the status and open the live view. */
export interface ComputerAccess {
  api: ComputerApi;
  /** WebSocket URL of the desktop stream, without a query (`ws://host/v1/computer/stream`). */
  streamUrl: string;
  /** Current bearer token, or null once signed out. */
  getToken: () => string | null;
  /**
   * Renews the credentials (shared, deduplicated) after the stream closes with 4401. Without it
   * a 4401 ends the live view as signed out.
   */
  renew?: () => Promise<RenewResult>;
}

function computerUrl(base: string, agentId: string, suffix = ''): string {
  return `${base}/v1/agents/${encodeURIComponent(agentId)}/computer${suffix}`;
}

/**
 * Creates the computer client. Every call sends the current bearer token.
 * @param config - base URLs and token getter.
 * @returns the computer client.
 */
export function computerApi(config: ApiConfig): ComputerApi {
  const call = (
    agentId: string,
    suffix: string,
    body?: unknown,
    method?: 'POST' | 'PUT' | 'DELETE',
  ) => send<unknown>(config, computerUrl(config.apiUrl, agentId, suffix), body, method);
  return {
    getComputerStatus: async (agentId) => ComputerStatus.parse(await call(agentId, '')),
    getComputerSettings: async (agentId) =>
      ComputerSettings.parse(await call(agentId, '/settings')),
    putComputerSettings: async (agentId, request) =>
      ComputerSettingsSaved.parse(await call(agentId, '/settings', request, 'PUT')),
    deleteOwnComputer: async (agentId) => {
      await call(agentId, '/own', undefined, 'DELETE');
    },
    setControl: async (agentId, request) =>
      ComputerControlResponse.parse(await call(agentId, '/control', request, 'POST')),
    createViewTicket: async (agentId) =>
      ComputerViewTicket.parse(await call(agentId, '/view-ticket', {}, 'POST')),
  };
}

/**
 * URL and subprotocols of one stream connection. The bearer rides in a subprotocol because
 * browsers cannot set headers on a WebSocket.
 * @param streamUrl - stream endpoint without a query.
 * @param agentId - agent whose desktop to watch.
 * @param ticket - fresh single-use ticket.
 * @param token - bearer token.
 * @returns what to pass to `new WebSocket`.
 */
export function computerStreamTarget(
  streamUrl: string,
  agentId: string,
  ticket: string,
  token: string,
): { url: string; protocols: string[] } {
  const query = new URLSearchParams({ ticket, agent: agentId });
  return {
    url: `${streamUrl}?${query.toString()}`,
    protocols: [BINARY_PROTOCOL, `${COMPUTER_STREAM_BEARER_PROTOCOL}${token}`],
  };
}
