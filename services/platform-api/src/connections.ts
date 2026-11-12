import type { Client } from '@connectrpc/connect';
import { CreateConnectionRequest } from '@magnet/api-contract';
import type {
  ConnectionItem,
  ConnectionStep,
  CreateConnectionResponse,
  RegisterConnectorResponse,
} from '@magnet/api-contract';
import type { ConnectionCredentials, ToolConnection } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';
import { z } from 'zod';
import {
  CONNECTION_PATH,
  CONN_HANDLE_PREFIX,
  HTTP_BAD_REQUEST,
  HTTP_CREATED,
  HTTP_OK,
  HTTP_UNAVAILABLE,
  failRegistry,
  mappedRegistry,
  parseBody,
  toRef,
} from './connector-shared.js';
import type { Ctx } from './connector-shared.js';
import { changeCounts } from './connection-changes.js';
import type { ChangeCounts } from './connection-changes.js';
import { UPSTREAM_RETRY_AFTER_SECONDS, upstreamStatus } from './upstream-errors.js';

/** The oauth-broker credentials client. */
export type Creds = Client<typeof ConnectionCredentials>;

const HTTP_NO_CONTENT = 204;
const HTTP_NOT_FOUND = 404;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const MS_PER_SECOND = 1000;
const NS_PER_MS = 1_000_000;
/** Provider recorded on a connection made with a pasted key. */
const CONNECTION_PROVIDER = 'custom_mcp';
/** Auth kind of a connection signed in through the broker's OAuth flow (as connectors-listed.ts). */
const OAUTH_AUTH_KIND = 'oauth';

/** The caller and one of their connections. */
export type Ids = { userId: string; connectionId: string };

const NO_CHANGES: ChangeCounts = { pending_changes: 0, paused_tools: 0 };
const BASE = 'http://localhost';
/** `counts=0` on GET /v1/connections leaves the change counts out; any other value keeps them. */
const CountsOptOut = z.literal('0');

function toItem(
  x: ToolConnection,
  serverId = x.mcpServerId,
  counts: ChangeCounts = NO_CHANGES,
): ConnectionItem {
  return itemOf(x, serverId, counts);
}

/** The list item of a connection with `counts` spread before `created_at` (empty leaves them out). */
function itemOf<T extends Partial<ChangeCounts>>(x: ToolConnection, serverId: string, counts: T) {
  const ts = x.createdAt;
  const ms = ts ? Number(ts.seconds) * MS_PER_SECOND + Math.floor(ts.nanos / NS_PER_MS) : 0;
  return {
    ...{ id: x.id, name: x.name, auth_kind: x.authKind, host: x.host },
    status: x.status as ConnectionItem['status'],
    mcp_server_id: serverId === '' ? null : serverId,
    write_enabled: x.writeEnabled === true,
    listed_id: x.authKind === OAUTH_AUTH_KIND ? x.provider : '',
    ...counts,
    created_at: new Date(ms).toISOString(),
  };
}

/** Whether the request opts out of the change counts with exactly `counts=0`. */
function skipsCounts(c: Ctx): boolean {
  const raw = new URL(c.req.url ?? '/', BASE).searchParams.get('counts');
  return CountsOptOut.safeParse(raw).success;
}

async function listConnections(c: Ctx): Promise<void> {
  try {
    const r = await c.tools.listConnections({ userId: c.userId });
    if (skipsCounts(c)) {
      return sendJson(
        c.res,
        HTTP_OK,
        r.connections.map((x) => itemOf(x, x.mcpServerId, {})),
      );
    }
    const counts = await changeCounts(c, r.connections);
    sendJson(
      c.res,
      HTTP_OK,
      r.connections.map((x) => toItem(x, x.mcpServerId, counts.get(x.id))),
    );
  } catch (err) {
    failRegistry(c.res, err);
  }
}

/** Answer a step failure with fixed text plus the step detail; 503 carries `Retry-After`. */
function sendStepFailure(c: Ctx, status: number, text: [string, string], extra: object): void {
  if (status === HTTP_UNAVAILABLE) {
    c.res.setHeader('retry-after', String(UPSTREAM_RETRY_AFTER_SECONDS));
  }
  sendError(c.res, status, ...text, { ...extra });
}

/** Remove the stored key and revoke the connection; returns the cleanup steps that failed. */
async function compensate(c: Ctx, creds: Creds, ids: Ids): Promise<ConnectionStep[]> {
  const failed: ConnectionStep[] = [];
  await creds.deleteCredential(ids).catch(() => failed.push('delete_credential'));
  await c.tools
    .setConnectionStatus({ ...ids, status: 'revoked' })
    .catch(() => failed.push('revoke_connection'));
  if (failed.length > 0) {
    c.logger?.warn({ connectionId: ids.connectionId, failed }, 'connection cleanup failed');
  }
  return failed;
}

/** Undo a connect that failed at `step`, then answer naming the step and any failed cleanup. */
export async function failConnect(
  c: Ctx,
  creds: Creds,
  ids: Ids,
  step: ConnectionStep,
  err: unknown,
) {
  const cleanup_failed = await compensate(c, creds, ids);
  const mapped = step === 'put_api_key' ? undefined : mappedRegistry(err);
  const [status, code, message] = mapped ?? [
    upstreamStatus(err),
    'connect_failed',
    `connecting failed at ${step}`,
  ];
  sendStepFailure(c, status, [code, message], { failed_step: step, cleanup_failed });
}

/** Register the server bound to the new connection (`conn.<id>`); undo the connect on failure. */
async function bindServer(
  c: Ctx,
  creds: Creds,
  body: CreateConnectionRequest,
  conn: ToolConnection,
) {
  let server: RegisterConnectorResponse;
  try {
    const r = await c.tools.registerMcpServer({
      ...{ userId: c.userId, url: body.url, authMethod: '', prefix: body.prefix },
      credentialHandle: `${CONN_HANDLE_PREFIX}${conn.id}`,
      ...{ expectedSchemaHash: body.expected_schema_hash, riskClasses: body.risk_classes },
    });
    server = { id: r.id, tools: r.tools.map(toRef) };
  } catch (err) {
    const ids = { userId: c.userId, connectionId: conn.id };
    return failConnect(c, creds, ids, 'register_server', err);
  }
  const out: CreateConnectionResponse = { connection: toItem(conn, server.id), server };
  sendJson(c.res, HTTP_CREATED, out);
}

/** The new connection record (it carries no key), or undefined after answering the failure. */
export async function createRow(
  c: Ctx,
  name: string,
  host: string,
): Promise<ToolConnection | undefined> {
  try {
    return await c.tools.createConnection({
      ...{ userId: c.userId, name, authKind: 'api_key', host },
      ...{ provider: CONNECTION_PROVIDER, scopes: [], vaultRef: '' },
    });
  } catch (err) {
    failRegistry(c.res, err);
    return undefined;
  }
}

/** Connect with a pasted key: registry CreateConnection, broker PutApiKey, then register. */
async function connect(c: Ctx, creds: Creds): Promise<void> {
  const body = await parseBody(c, CreateConnectionRequest);
  if (body === undefined) return;
  const host = new URL(body.url).hostname.toLowerCase();
  const conn = await createRow(c, body.name, host);
  if (conn === undefined) return;
  const ids = { userId: c.userId, connectionId: conn.id };
  try {
    await creds.putApiKey({
      ...ids,
      host,
      header: body.header,
      scheme: body.scheme,
      value: body.api_key,
    });
  } catch (err) {
    return failConnect(c, creds, ids, 'put_api_key', err);
  }
  await bindServer(c, creds, body, conn);
}

/** Broker DeleteCredential, registry DisconnectMcpServer (when bound), then revoke the record. */
function disconnectSteps(c: Ctx, creds: Creds, conn: ToolConnection) {
  const ids = { userId: c.userId, connectionId: conn.id };
  const serverId = conn.mcpServerId;
  const steps: [ConnectionStep, () => Promise<unknown>][] = [
    ['delete_credential', () => creds.deleteCredential(ids)],
    [
      'disconnect_server',
      async () => serverId === '' || c.tools.disconnectMcpServer({ userId: c.userId, serverId }),
    ],
    ['revoke_connection', () => c.tools.setConnectionStatus({ ...ids, status: 'revoked' })],
  ];
  return steps;
}

/** Run the disconnect steps in order; stops at the first failure and names it. */
async function runDisconnect(c: Ctx, creds: Creds, conn: ToolConnection): Promise<void> {
  const completed_steps: ConnectionStep[] = [];
  for (const [step, run] of disconnectSteps(c, creds, conn)) {
    try {
      await run();
    } catch (err) {
      const text: [string, string] = [
        'disconnect_incomplete',
        `disconnecting stopped at ${step}; retry`,
      ];
      return sendStepFailure(c, upstreamStatus(err), text, { failed_step: step, completed_steps });
    }
    completed_steps.push(step);
  }
  c.res.writeHead(HTTP_NO_CONTENT).end();
}

async function disconnect(c: Ctx, creds: Creds, id: string): Promise<void> {
  if (!ULID.test(id)) return sendError(c.res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid id');
  let conn: ToolConnection | undefined;
  try {
    const r = await c.tools.listConnections({ userId: c.userId });
    conn = r.connections.find((x) => x.id === id);
  } catch (err) {
    return failRegistry(c.res, err);
  }
  if (conn === undefined) return sendError(c.res, HTTP_NOT_FOUND, 'not_found', 'not found');
  await runDisconnect(c, creds, conn);
}

/**
 * Handle the connection routes (list, connect, disconnect).
 * @param c - request context.
 * @param creds - oauth-broker credentials client; absent answers 503 for connect/disconnect.
 * @param path - request path.
 */
export function dispatchConnections(c: Ctx, creds: Creds | undefined, path: string): Promise<void> {
  if (c.req.method === 'GET') return listConnections(c);
  if (creds === undefined) {
    sendError(c.res, HTTP_UNAVAILABLE, 'credentials_unavailable', 'credential store unavailable');
    return Promise.resolve();
  }
  const id = CONNECTION_PATH.exec(path)?.[1];
  return id === undefined ? connect(c, creds) : disconnect(c, creds, id);
}
