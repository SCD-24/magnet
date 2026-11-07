import type { IncomingMessage, ServerResponse } from 'node:http';
import { ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { PreviewConnectorRequest, RegisterConnectorRequest } from '@magnet/api-contract';
import type { ConnectorListItem, RegisterConnectorResponse } from '@magnet/api-contract';
import { listUserSecrets, withUserContext } from '@magnet/db';
import type { ConnectionCredentials, ToolAdmin } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { previewWithKey } from './connection-preview.js';
import { dispatchConnections } from './connections.js';
import type { Creds } from './connections.js';
import {
  CONNECTION_PATH,
  CONN_HANDLE_PREFIX,
  HTTP_CREATED,
  HTTP_OK,
  HTTP_UNAVAILABLE,
  HTTP_UNPROCESSABLE,
  failRegistry,
  parseBody,
  toPreview,
  toRef,
} from './connector-shared.js';
import type { Ctx } from './connector-shared.js';

/** Path of the connector list (GET). */
export const CONNECTORS_PATH = '/v1/connectors';
/** Path of registering a custom connector (POST). */
export const CUSTOM_CONNECTOR_PATH = '/v1/connectors/custom';
/** Path of previewing a custom connector (POST). */
export const CUSTOM_PREVIEW_PATH = '/v1/connectors/custom/preview';
/** Path of the caller's connections (GET list, POST connect with a pasted key). */
export const CONNECTIONS_PATH = '/v1/connections';

/** Dependencies of the connector routes. */
export interface ConnectorsDeps {
  pool: pg.Pool;
  /** Tool registry client; absent when TOOL_REGISTRY_URL is unset (routes answer 503). */
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
  /** oauth-broker client; absent when OAUTH_BROKER_URL is unset (connect/disconnect answer 503). */
  connectionCredentials?: Client<typeof ConnectionCredentials> | undefined;
  /** Receives cleanup failures (ids and step names only, never a key). */
  logger?: Logger | undefined;
}

const USER_HANDLE_PREFIX = 'user.';

/**
 * Whether a request is one of the connector routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isConnectorsRoute(method: string | undefined, path: string): boolean {
  if (path === CONNECTORS_PATH) return method === 'GET';
  if (path === CONNECTIONS_PATH) return method === 'GET' || method === 'POST';
  if (CONNECTION_PATH.test(path)) return method === 'DELETE';
  return (path === CUSTOM_CONNECTOR_PATH || path === CUSTOM_PREVIEW_PATH) && method === 'POST';
}

/**
 * Whether `id` is one of the caller's own active connections, created for `host` (and, when
 * `unbound`, not yet bound to a server).
 */
async function connectionUsable(
  c: Ctx,
  id: string,
  host: string,
  unbound: boolean,
): Promise<boolean> {
  const r = await c.tools.listConnections({ userId: c.userId });
  return r.connections.some(
    (x) =>
      x.id === id && x.status === 'active' && x.host === host && (!unbound || x.mcpServerId === ''),
  );
}

/**
 * Whether a credential handle may be used with a URL: empty, `user.<name>` of one of the
 * caller's own secrets that is set and bound to the URL's host, or `conn.<id>` of one of the
 * caller's own active connections created for that host.
 */
async function handleUsable(
  c: Ctx,
  url: string,
  handle: string,
  unbound: boolean,
): Promise<boolean> {
  if (handle === '') return true;
  const host = new URL(url).hostname.toLowerCase();
  if (handle.startsWith(CONN_HANDLE_PREFIX)) {
    return connectionUsable(c, handle.slice(CONN_HANDLE_PREFIX.length), host, unbound);
  }
  if (!handle.startsWith(USER_HANDLE_PREFIX)) return false;
  const name = handle.slice(USER_HANDLE_PREFIX.length);
  const rows = await withUserContext(c.pool, c.userId, async (client) => {
    await client.query('SET LOCAL ROLE platform_api_secrets');
    return listUserSecrets(client, c.userId);
  });
  return rows.some((r) => r.name === name && r.status === 'set' && r.host.toLowerCase() === host);
}

/** Whether the handle is usable; answers 422 with one fixed message otherwise. */
async function credentialAllowed(
  c: Ctx,
  url: string,
  handle: string,
  unbound = false,
): Promise<boolean> {
  try {
    if (await handleUsable(c, url, handle, unbound)) return true;
  } catch (err) {
    if (!(err instanceof ConnectError)) throw err;
    failRegistry(c.res, err);
    return false;
  }
  sendError(c.res, HTTP_UNPROCESSABLE, 'credential_not_usable', 'credential handle is not usable');
  return false;
}

/** Preview a server; with `api_key` a connection holding the key is created first. */
async function preview(c: Ctx, creds: Creds | undefined): Promise<void> {
  const body = await parseBody(c, PreviewConnectorRequest);
  if (body === undefined) return;
  if (body.api_key !== undefined) return previewWithKey(c, creds, body, body.api_key);
  const credentialHandle = body.credential_handle ?? '';
  if (!(await credentialAllowed(c, body.url, credentialHandle))) return;
  try {
    const r = await c.tools.previewMcpServer({ url: body.url, credentialHandle, userId: c.userId });
    sendJson(c.res, HTTP_OK, toPreview(r));
  } catch (err) {
    failRegistry(c.res, err);
  }
}

/**
 * Register a server. With `connection_id` it binds that existing, unbound connection
 * (`conn.<id>`); a failure leaves the connection in place so the caller can retry or cancel.
 */
async function register(c: Ctx): Promise<void> {
  const body = await parseBody(c, RegisterConnectorRequest);
  if (body === undefined) return;
  const bound = body.connection_id;
  const handle = bound === undefined ? body.credential_handle : `${CONN_HANDLE_PREFIX}${bound}`;
  if (!(await credentialAllowed(c, body.url, handle, bound !== undefined))) return;
  try {
    const r = await c.tools.registerMcpServer({
      ...{ userId: c.userId, url: body.url, authMethod: '', prefix: body.prefix },
      ...{ credentialHandle: handle, expectedSchemaHash: body.expected_schema_hash },
      riskClasses: body.risk_classes,
    });
    const out: RegisterConnectorResponse = { id: r.id, tools: r.tools.map(toRef) };
    sendJson(c.res, HTTP_CREATED, out);
  } catch (err) {
    failRegistry(c.res, err);
  }
}

async function list(c: Ctx): Promise<void> {
  try {
    const r = await c.tools.listMcpServers({ userId: c.userId });
    const out: ConnectorListItem[] = r.servers.map((s) => ({
      ...{ id: s.id, url: s.url, prefix: s.prefix },
      ...{ credential_handle: s.credentialHandle, schema_hash: s.schemaHash },
      tools: s.tools.map(toRef),
    }));
    sendJson(c.res, HTTP_OK, out);
  } catch (err) {
    failRegistry(c.res, err);
  }
}

/**
 * Handle the connector routes: `POST /v1/connectors/custom/preview` (introspect a remote MCP
 * server and hash its tools; with `api_key` it first creates a connection holding the key),
 * `POST /v1/connectors/custom` (register it against the reviewed schema hash, optionally bound
 * to such a connection by `connection_id`), `GET /v1/connectors` (the caller's servers), and the connection routes
 * `POST /v1/connections` (connect with a pasted key), `GET /v1/connections` and
 * `DELETE /v1/connections/:id`. A credential handle must be empty, `user.<name>` of the caller's
 * own set secret bound to the URL's host, or `conn.<id>` of the caller's own active connection
 * for that host, else 422 before any registry call.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when no connector route matches.
 */
export function dispatchConnectors(
  deps: ConnectorsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isConnectorsRoute(req.method, path)) return null;
  if (deps.toolAdmin === undefined) {
    sendError(res, HTTP_UNAVAILABLE, 'tool_admin_unavailable', 'tool admin unavailable');
    return Promise.resolve();
  }
  const c = { userId, req, res, tools: deps.toolAdmin, pool: deps.pool, logger: deps.logger };
  if (path === CONNECTORS_PATH) return list(c);
  if (path === CUSTOM_PREVIEW_PATH) return preview(c, deps.connectionCredentials);
  if (path === CUSTOM_CONNECTOR_PATH) return register(c);
  return dispatchConnections(c, deps.connectionCredentials, path);
}
