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

/** Input of a new connection. `header` and `scheme` may be omitted to take the server defaults. */
export type NewConnection = z.input<typeof CreateConnectionRequest>;

/** Options of the connection list. `counts: false` sends `counts=0`, which leaves the counts out. */
export interface ListConnectionsOptions {
  counts: false;
}

/** Calls of the connections API (`/v1/connectors`, `/v1/connections`, agent grants). */
export interface ConnectionsApi {
  /** Introspects a remote MCP server and hashes its tools. Registers nothing. */
  previewConnector(body: PreviewConnectorRequest): Promise<PreviewConnectorResponse>;
  /** Registers a previewed server against the schema hash the user reviewed. */
  registerConnector(body: RegisterConnectorRequest): Promise<RegisterConnectorResponse>;
  /** The caller's custom connectors. */
  listConnectors(): Promise<ConnectorListItem[]>;
  /** The caller's connections that are not revoked. */
  listConnections(): Promise<ConnectionItem[]>;
  /** The same list without `pending_changes` and `paused_tools`, unparsed; the caller parses it. */
  listConnections(options: ListConnectionsOptions): Promise<unknown>;
  /** The pending change of a connection's custom server; `schema_hash` is empty when none. */
  getConnectionChanges(id: string): Promise<ConnectionChangesResponse>;
  /** Approves the reviewed change with a risk class per tool; the server re-checks the hash. */
  approveConnectionChanges(
    id: string,
    body: ApproveChangesRequest,
  ): Promise<RegisterConnectorResponse>;
  /** Removes a connection. A stop part-way answers with a DisconnectFailureBody. */
  deleteConnection(id: string): Promise<void>;
  /** Connects a remote MCP server with a pasted key, which goes only in the request body. */
  createConnection(body: NewConnection): Promise<CreateConnectionResponse>;
  /** Grants an agent the tools of a connection; `write` also grants its write tools. */
  grantAgentConnection(
    agentId: string,
    connectionId: string,
    body?: PutAgentConnectionRequest,
  ): Promise<PutAgentConnectionResponse>;
  /** The actions of one tool on the agent's allowlist, each with its risk class. */
  getAgentToolPermissions(agentId: string, toolId: string): Promise<ToolPermissionsResponse>;
  /** The reviewed connectors the caller may connect with one click. */
  listListed(): Promise<ListedConnectorItem[]>;
  /** Starts a read-only sign-in to a listed connector; answers the provider's authorize URL. */
  startListed(listedId: string): Promise<StartListedResponse>;
  /** Posts the provider's `state` and `code` from `/oauth/callback`. Both are secrets. */
  completeListed(body: CompleteListedRequest): Promise<CompleteListedResponse>;
  /** Starts the sign-in that grants write scopes on a connection. */
  enableWrite(connectionId: string): Promise<EnableWriteResponse>;
}

/**
 * Builds the connections client; responses are validated against the contract schemas.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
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

/** The list call: parsed with its counts by default, the raw lean list with `counts: false`. */
function listConnections(config: ApiConfig, url: string): ConnectionsApi['listConnections'] {
  async function list(): Promise<ConnectionItem[]>;
  async function list(options: ListConnectionsOptions): Promise<unknown>;
  async function list(options?: ListConnectionsOptions): Promise<unknown> {
    if (options?.counts === false) return send(config, `${url}?counts=0`);
    return ConnectionList.parse(await send(config, url));
  }
  return list;
}

/** The calls that read and approve the pending change of a connection. */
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

/** The listed connector calls: the catalogue, starting and completing a sign-in, enabling write. */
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

/** Short user-facing text per listed connector error code; the server's own text is never shown. */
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

/**
 * The text to show for a failed listed connector call, from its error code only.
 * @param error - the thrown value.
 * @param fallback - the text when the code is not known.
 * @returns a short sentence safe to show.
 */
export function listedErrorText(error: unknown, fallback: string): string {
  const code = error instanceof ApiError ? error.reason || error.code : '';
  return Object.hasOwn(LISTED_ERROR_TEXT, code) ? (LISTED_ERROR_TEXT[code] ?? fallback) : fallback;
}

/** The calls scoped to an agent: grant a connection, read the risk classes of a granted tool. */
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

/**
 * Posts a new connection. A failure that echoes the pasted key is rethrown without its body.
 * @param config - base URLs and token getter.
 * @param url - the connections collection URL.
 * @param body - the connection, with the pasted key.
 * @returns the new connection and its server.
 */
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

/**
 * Drops the error body and reason when either carries the pasted key.
 * @param error - the thrown value.
 * @param key - the pasted key.
 * @returns the error, or a copy with no body or reason when it held the key.
 */
function withoutKey(error: unknown, key: string): unknown {
  if (!(error instanceof ApiError)) return error;
  const echoed = error.reason.includes(key) || JSON.stringify(error.body ?? null).includes(key);
  return echoed ? new ApiError(error.status, error.code, '', undefined) : error;
}

/**
 * Reads a failed call's body as the given failure shape.
 * @param error - the thrown value.
 * @param schema - the failure body schema.
 * @returns the parsed body, or null when the error is not an ApiError of that shape.
 */
function failureOf<T>(error: unknown, schema: z.ZodType<T>): T | null {
  if (!(error instanceof ApiError)) return null;
  const parsed = schema.safeParse(error.body);
  return parsed.success ? parsed.data : null;
}

/**
 * The step-failure body of a failed connect, or null when the error does not carry one.
 * @param error - the thrown value.
 * @returns the failed step and the cleanup steps that failed too.
 */
export function connectFailureOf(error: unknown): ConnectFailureBody | null {
  return failureOf(error, ConnectFailureBody);
}

/**
 * The step-failure body of a failed disconnect, or null when the error does not carry one.
 * @param error - the thrown value.
 * @returns the failed step and the steps already done.
 */
export function disconnectFailureOf(error: unknown): DisconnectFailureBody | null {
  return failureOf(error, DisconnectFailureBody);
}
