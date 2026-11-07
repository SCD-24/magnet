import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { withUserContext } from '@magnet/db';
import type {
  CreateToolConnectionRequest,
  DisconnectMcpServerRequest,
  DisconnectMcpServerResponseSchema,
  ListToolConnectionsRequest,
  ListToolConnectionsResponseSchema,
  RegisterMcpServerRequest,
  SetToolConnectionStatusRequest,
  ToolConnectionSchema,
} from '@magnet/guard-proto';
import { requireCaller, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { ULID_RE, newUlid, requireUserId } from './admin-common.js';
import type { Req } from './admin-common.js';
import { CALLERS as SERVER_CALLERS, invalid } from './mcp-preview.js';
import { revokeServer } from './mcp-store.js';
import type { ToolRiskLogger } from './tool-risk.js';

/** Callers of the connection-record RPCs. */
export const CONNECTION_CALLERS = [spiffeId('platform-api'), spiffeId('oauth-broker')];
const AUTH_KINDS = new Set(['api_key', 'oauth']);
const STATUSES = new Set(['active', 'revoked', 'needs_reconnect']);
/** Credential handle prefix of a server bound to a connection: `conn.<connection id>`. */
const CONNECTION_HANDLE_PREFIX = 'conn.';
const MAX_NAME_CHARS = 128;
const MAX_HOST_CHARS = 253;
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

type ConnectionInit = MessageInitShape<typeof ToolConnectionSchema>;

/** Row of tools.oauth_connection as returned by CONNECTION_COLUMNS. */
export interface ConnectionRow {
  id: string;
  name: string | null;
  auth_kind: string | null;
  host: string | null;
  provider: string;
  scopes: string[];
  status: string;
  mcp_server_id: string | null;
  created_at: Date;
  write_enabled: boolean;
}

export const CONNECTION_COLUMNS =
  'id, name, auth_kind, host, provider, scopes, status, mcp_server_id, created_at, write_enabled';

/** Wire form of a connection row; never carries the vault ref. */
export function toConnection(row: ConnectionRow): ConnectionInit {
  return {
    id: row.id,
    name: row.name ?? '',
    authKind: row.auth_kind ?? '',
    host: row.host ?? '',
    provider: row.provider,
    scopes: row.scopes,
    status: row.status,
    mcpServerId: row.mcp_server_id ?? '',
    createdAt: timestampFromDate(row.created_at),
    writeEnabled: row.write_enabled,
  };
}

/** @throws ConnectError InvalidArgument unless `id` is a ULID. */
export function requireConnectionId(id: string): void {
  if (!ULID_RE.test(id)) throw invalid('invalid connection_id');
}

/** Lowercased host; InvalidArgument unless it is a DNS host name. */
function requireHost(raw: string): string {
  const host = raw.toLowerCase();
  if (host.length > MAX_HOST_CHARS || !HOST_RE.test(host)) throw invalid('invalid host');
  return host;
}

function createCreate(pool: pg.Pool, logger: ToolRiskLogger) {
  return async (req: Req<CreateToolConnectionRequest>, ctx: HandlerContext) => {
    requireCaller(ctx, CONNECTION_CALLERS);
    requireUserId(req.userId);
    if (!AUTH_KINDS.has(req.authKind)) throw invalid('invalid auth_kind');
    const name = req.name.trim();
    if (name === '' || name.length > MAX_NAME_CHARS) throw invalid('invalid name');
    const host = requireHost(req.host);
    const id = newUlid();
    const row = await withUserContext(pool, req.userId, async (c) => {
      const res = await c.query<ConnectionRow>(
        `INSERT INTO tools.oauth_connection
           (id, user_id, provider, scopes, vault_ref, status, name, auth_kind, host)
         VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8) RETURNING ${CONNECTION_COLUMNS}`,
        [id, req.userId, req.provider, req.scopes, req.vaultRef, name, req.authKind, host],
      );
      return res.rows[0] as ConnectionRow;
    });
    logger.info({ connectionId: id, authKind: req.authKind }, 'connection created');
    return toConnection(row);
  };
}

function createList(pool: pg.Pool) {
  return async (
    req: Req<ListToolConnectionsRequest>,
    ctx: HandlerContext,
  ): Promise<MessageInitShape<typeof ListToolConnectionsResponseSchema>> => {
    requireCaller(ctx, CONNECTION_CALLERS);
    requireUserId(req.userId);
    const res = await withUserContext(pool, req.userId, (c) =>
      c.query<ConnectionRow>(
        `SELECT ${CONNECTION_COLUMNS} FROM tools.oauth_connection
         WHERE user_id = $1 AND status <> 'revoked' ORDER BY created_at, id`,
        [req.userId],
      ),
    );
    return { connections: res.rows.map(toConnection) };
  };
}

/** Set the status; a revoked connection stays revoked (setting revoked again is a no-op). */
async function updateStatus(
  c: pg.PoolClient,
  req: Req<SetToolConnectionStatusRequest>,
): Promise<ConnectionRow> {
  const res = await c.query<ConnectionRow>(
    `UPDATE tools.oauth_connection SET status = $3
     WHERE id = $1 AND user_id = $2 AND (status <> 'revoked' OR $3 = 'revoked')
     RETURNING ${CONNECTION_COLUMNS}`,
    [req.connectionId, req.userId, req.status],
  );
  const row = res.rows[0];
  if (row !== undefined) return row;
  const exists = await c.query(
    'SELECT 1 FROM tools.oauth_connection WHERE id = $1 AND user_id = $2',
    [req.connectionId, req.userId],
  );
  if (exists.rowCount === 0) throw new ConnectError('unknown connection', Code.NotFound);
  throw new ConnectError('connection_revoked', Code.FailedPrecondition);
}

function createSetStatus(pool: pg.Pool, logger: ToolRiskLogger) {
  return async (req: Req<SetToolConnectionStatusRequest>, ctx: HandlerContext) => {
    requireCaller(ctx, CONNECTION_CALLERS);
    requireUserId(req.userId);
    requireConnectionId(req.connectionId);
    if (!STATUSES.has(req.status)) throw invalid('invalid status');
    const row = await withUserContext(pool, req.userId, (c) => updateStatus(c, req));
    logger.info({ connectionId: row.id, status: row.status }, 'connection status set');
    return toConnection(row);
  };
}

function createDisconnect(pool: pg.Pool, logger: ToolRiskLogger) {
  return async (
    req: Req<DisconnectMcpServerRequest>,
    ctx: HandlerContext,
  ): Promise<MessageInitShape<typeof DisconnectMcpServerResponseSchema>> => {
    requireCaller(ctx, SERVER_CALLERS);
    requireUserId(req.userId);
    if (!ULID_RE.test(req.serverId)) throw invalid('invalid server_id');
    const ids = await withUserContext(pool, req.userId, (c) =>
      revokeServer(c, req.userId, req.serverId),
    );
    if (ids === undefined) throw new ConnectError('unknown mcp server', Code.NotFound);
    logger.info({ serverId: req.serverId, count: ids.length }, 'mcp server disconnected');
    return { revokedToolIds: ids };
  };
}

type BindReq = Pick<Req<RegisterMcpServerRequest>, 'userId' | 'credentialHandle'>;

/**
 * Connection id named by a `conn.<connection id>` credential handle; undefined for any other handle.
 * @throws ConnectError InvalidArgument when the handle has the prefix but no valid id.
 */
export function boundConnectionId(handle: string): string | undefined {
  if (!handle.startsWith(CONNECTION_HANDLE_PREFIX)) return undefined;
  const id = handle.slice(CONNECTION_HANDLE_PREFIX.length);
  requireConnectionId(id);
  return id;
}

/**
 * Lock the connection and refuse it unless it is the user's, active, and not bound to a server
 * that is still registered.
 */
async function lockUsable(c: pg.PoolClient, userId: string, connectionId: string): Promise<void> {
  const res = await c.query<{ status: string; server_status: string | null }>(
    `SELECT c.status, s.status AS server_status FROM tools.oauth_connection c
     LEFT JOIN tools.mcp_server s ON s.id = c.mcp_server_id
     WHERE c.id = $1 AND c.user_id = $2 FOR UPDATE OF c`,
    [connectionId, userId],
  );
  const row = res.rows[0];
  if (row === undefined) throw new ConnectError('unknown connection', Code.NotFound);
  if (row.status !== 'active') {
    throw new ConnectError('connection_not_active', Code.FailedPrecondition);
  }
  if (row.server_status !== null && row.server_status !== 'revoked') {
    throw new ConnectError('connection_in_use', Code.FailedPrecondition);
  }
}

/**
 * Before introspection: a `conn.<id>` handle must name a usable connection of the user.
 * @throws ConnectError InvalidArgument for a malformed id; NotFound / FailedPrecondition when unusable.
 */
export async function assertBindable(pool: pg.Pool, req: BindReq): Promise<void> {
  const id = boundConnectionId(req.credentialHandle);
  if (id === undefined) return;
  await withUserContext(pool, req.userId, (c) => lockUsable(c, req.userId, id));
}

/** Link the handle's connection (if any) to the new server, re-checking it under a row lock. */
export async function bindConnection(
  c: pg.PoolClient,
  req: BindReq,
  serverId: string,
): Promise<void> {
  const id = boundConnectionId(req.credentialHandle);
  if (id === undefined) return;
  await lockUsable(c, req.userId, id);
  await c.query(
    'UPDATE tools.oauth_connection SET mcp_server_id = $3 WHERE id = $1 AND user_id = $2',
    [id, req.userId, serverId],
  );
}

/**
 * Build the connection half of the ToolAdmin service: CreateConnection, ListConnections and
 * SetConnectionStatus (callers platform-api and oauth-broker) and DisconnectMcpServer
 * (caller platform-api).
 * @param pool - pg pool; every query runs under RLS for the acting user.
 * @param logger - structured logger; ids and statuses only, never vault refs.
 */
export function createConnectionsAdmin(pool: pg.Pool, logger: ToolRiskLogger) {
  return {
    createConnection: createCreate(pool, logger),
    listConnections: createList(pool),
    setConnectionStatus: createSetStatus(pool, logger),
    disconnectMcpServer: createDisconnect(pool, logger),
  };
}
