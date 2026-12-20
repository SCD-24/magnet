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

export const CONNECTORS_PATH = '/v1/connectors';
export const CUSTOM_CONNECTOR_PATH = '/v1/connectors/custom';
export const CUSTOM_PREVIEW_PATH = '/v1/connectors/custom/preview';
export const CONNECTIONS_PATH = '/v1/connections';

export interface ConnectorsDeps {
  pool: pg.Pool;
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
  connectionCredentials?: Client<typeof ConnectionCredentials> | undefined;
  logger?: Logger | undefined;
}

const USER_HANDLE_PREFIX = 'user.';

export function isConnectorsRoute(method: string | undefined, path: string): boolean {
  if (path === CONNECTORS_PATH) return method === 'GET';
  if (path === CONNECTIONS_PATH) return method === 'GET' || method === 'POST';
  if (CONNECTION_PATH.test(path)) return method === 'DELETE';
  return (path === CUSTOM_CONNECTOR_PATH || path === CUSTOM_PREVIEW_PATH) && method === 'POST';
}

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
