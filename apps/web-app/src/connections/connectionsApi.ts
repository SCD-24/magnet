import {
  CompleteListedResponse,
  ConnectFailureBody,
  ConnectionChangesResponse,
  ConnectionList,
  ConnectorListItem,
  CreateConnectionRequest,
  CreateConnectionResponse,
  DisconnectFailureBody,
  EnableWriteResponse,
  ListedConnectorList,
  PreviewConnectorResponse,
  PutAgentConnectionResponse,
  RegisterConnectorResponse,
  StartListedResponse,
  ToolPermissionsResponse,
  type ApproveChangesRequest,
  type CompleteListedRequest,
  type ConnectionItem,
  type ListedConnectorItem,
  type PreviewConnectorRequest,
  type PutAgentConnectionRequest,
  type RegisterConnectorRequest,
} from '@magnet/api-contract';
import type { z } from 'zod';
import { ApiError, send, type ApiConfig } from '../api';

export type NewConnection = z.input<typeof CreateConnectionRequest>;

export interface ListConnectionsOptions {
  counts: false;
}

export interface ConnectionsApi {
  previewConnector(body: PreviewConnectorRequest): Promise<PreviewConnectorResponse>;
  registerConnector(body: RegisterConnectorRequest): Promise<RegisterConnectorResponse>;
  listConnectors(): Promise<ConnectorListItem[]>;
  listConnections(): Promise<ConnectionItem[]>;
  listConnections(options: ListConnectionsOptions): Promise<unknown>;
  getConnectionChanges(id: string): Promise<ConnectionChangesResponse>;
  approveConnectionChanges(
    id: string,
    body: ApproveChangesRequest,
  ): Promise<RegisterConnectorResponse>;
  deleteConnection(id: string): Promise<void>;
  createConnection(body: NewConnection): Promise<CreateConnectionResponse>;
  grantAgentConnection(
    agentId: string,
    connectionId: string,
    body?: PutAgentConnectionRequest,
  ): Promise<PutAgentConnectionResponse>;
  getAgentToolPermissions(agentId: string, toolId: string): Promise<ToolPermissionsResponse>;
  listListed(): Promise<ListedConnectorItem[]>;
  startListed(listedId: string): Promise<StartListedResponse>;
  completeListed(body: CompleteListedRequest): Promise<CompleteListedResponse>;
  enableWrite(connectionId: string): Promise<EnableWriteResponse>;
}

export function connectionsApi(config: ApiConfig): ConnectionsApi {
  const base = `${config.apiUrl}/v1`;
  const connections = `${base}/connections`;
  const customConnectors = `${base}/connectors/custom`;
  return {
    previewConnector: async (body) =>
      PreviewConnectorResponse.parse(await send(config, `${customConnectors}/preview`, body)),
    registerConnector: async (body) =>
      RegisterConnectorResponse.parse(await send(config, customConnectors, body)),
    listConnectors: async () =>
      ConnectorListItem.array().parse(await send(config, `${base}/connectors`)),
    listConnections: listConnections(config, connections),
    ...changeCalls(config, connections),
    deleteConnection: async (id) => {
      await send<void>(config, `${connections}/${encodeURIComponent(id)}`, undefined, 'DELETE');
    },
    createConnection: (body) => createConnection(config, connections, body),
    ...agentCalls(config, base),
    ...listedCalls(config, `${base}/connectors/listed`),
  };
}

function listConnections(config: ApiConfig, url: string): ConnectionsApi['listConnections'] {
  async function list(): Promise<ConnectionItem[]>;
  async function list(options: ListConnectionsOptions): Promise<unknown>;
  async function list(options?: ListConnectionsOptions): Promise<unknown> {
    if (options?.counts === false) return send(config, `${url}?counts=0`);
    return ConnectionList.parse(await send(config, url));
  }
  return list;
}

function changeCalls(
  config: ApiConfig,
  connections: string,
): Pick<ConnectionsApi, 'getConnectionChanges' | 'approveConnectionChanges'> {
  const changesUrl = (id: string) => `${connections}/${encodeURIComponent(id)}/changes`;
  return {
    getConnectionChanges: async (id) =>
      ConnectionChangesResponse.parse(await send(config, changesUrl(id))),
    approveConnectionChanges: async (id, body) =>
      RegisterConnectorResponse.parse(await send(config, `${changesUrl(id)}/approve`, body)),
  };
}

function listedCalls(
  config: ApiConfig,
  listed: string,
): Pick<ConnectionsApi, 'listListed' | 'startListed' | 'completeListed' | 'enableWrite'> {
  return {
    listListed: async () => ListedConnectorList.parse(await send(config, listed)),
    startListed: async (listedId) =>
      StartListedResponse.parse(await send(config, `${listed}/start`, { listed_id: listedId })),
    completeListed: async (body) =>
      CompleteListedResponse.parse(await send(config, `${listed}/complete`, body)),
    enableWrite: async (connectionId) =>
      EnableWriteResponse.parse(
        await send(config, `${listed}/enable-write`, { connection_id: connectionId }),
      ),
  };
}

const LISTED_ERROR_TEXT: Record<string, string> = {
  invalid_body: 'The sign-in reply was not valid. Start again.',
  authorization_invalid: 'This sign-in expired or was already used. Start again.',
  authorization_refused: 'The provider refused the sign-in. Start again.',
  authorization_failed: 'The sign-in could not be completed. Start again.',
  not_found: 'That app or connection was not found.',
  connection_not_listed: 'Writing can only be turned on for a connected app.',
  listed_connector_not_configured: 'This app cannot be connected yet.',
  oauth_broker_unavailable: 'Connecting is unavailable right now. Try again in a few minutes.',
  oauth_unavailable: 'Connecting is unavailable right now. Try again later.',
  tool_admin_unavailable: 'Connections are unavailable right now. Try again later.',
};

export function listedErrorText(error: unknown, fallback: string): string {
  const code = error instanceof ApiError ? error.reason || error.code : '';
  return Object.hasOwn(LISTED_ERROR_TEXT, code) ? (LISTED_ERROR_TEXT[code] ?? fallback) : fallback;
}

function agentCalls(
  config: ApiConfig,
  base: string,
): Pick<ConnectionsApi, 'grantAgentConnection' | 'getAgentToolPermissions'> {
  const agentUrl = (agentId: string) => `${base}/agents/${encodeURIComponent(agentId)}`;
  return {
    grantAgentConnection: async (agentId, connectionId, body = {}) => {
      const url = `${agentUrl(agentId)}/connections/${encodeURIComponent(connectionId)}`;
      return PutAgentConnectionResponse.parse(await send(config, url, body, 'PUT'));
    },
    getAgentToolPermissions: async (agentId, toolId) => {
      const url = `${agentUrl(agentId)}/tools/${encodeURIComponent(toolId)}/permissions`;
      return ToolPermissionsResponse.parse(await send(config, url));
    },
  };
}

async function createConnection(
  config: ApiConfig,
  url: string,
  body: NewConnection,
): Promise<CreateConnectionResponse> {
  try {
    return CreateConnectionResponse.parse(await send(config, url, body));
  } catch (error) {
    throw withoutKey(error, body.api_key);
  }
}

function withoutKey(error: unknown, key: string): unknown {
  if (!(error instanceof ApiError)) return error;
  const echoed = error.reason.includes(key) || JSON.stringify(error.body ?? null).includes(key);
  return echoed ? new ApiError(error.status, error.code, '', undefined) : error;
}

function failureOf<T>(error: unknown, schema: z.ZodType<T>): T | null {
  if (!(error instanceof ApiError)) return null;
  const parsed = schema.safeParse(error.body);
  return parsed.success ? parsed.data : null;
}

export function connectFailureOf(error: unknown): ConnectFailureBody | null {
  return failureOf(error, ConnectFailureBody);
}

export function disconnectFailureOf(error: unknown): DisconnectFailureBody | null {
  return failureOf(error, DisconnectFailureBody);
}
