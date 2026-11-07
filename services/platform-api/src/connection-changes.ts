import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import { ApproveChangesRequest } from '@magnet/api-contract';
import type {
  ConnectionChange,
  ConnectionChangesResponse,
  RegisterConnectorResponse,
} from '@magnet/api-contract';
import type { McpToolChange, ToolConnection } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';
import {
  HTTP_BAD_REQUEST,
  HTTP_OK,
  HTTP_UNAVAILABLE,
  failRegistry,
  parseBody,
  toRef,
} from './connector-shared.js';
import type { Ctx } from './connector-shared.js';
import type { ConnectorsDeps } from './connectors.js';

const CHANGES_PATH = /^\/v1\/connections\/([^/]+)\/changes$/;
const APPROVE_PATH = /^\/v1\/connections\/([^/]+)\/changes\/approve$/;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
/** Auth kind of a connection made from a listed connector; its tools are never reviewed. */
const LISTED_AUTH_KIND = 'oauth';
const LISTED_NOT_REVIEWABLE = 'listed_server_not_reviewable';

/** The pending-change counts a connection carries on its list item. */
export type ChangeCounts = { pending_changes: number; paused_tools: number };

/**
 * Whether a request is one of the connection change routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isConnectionChangesRoute(method: string | undefined, path: string): boolean {
  if (CHANGES_PATH.test(path)) return method === 'GET';
  return APPROVE_PATH.test(path) && method === 'POST';
}

const toChange = (x: McpToolChange): ConnectionChange => ({
  ...{ name: x.name, kind: x.kind as ConnectionChange['kind'], paused: x.paused },
  ...{ old_description: x.oldDescription, new_description: x.newDescription },
  ...{ old_schema_hash: x.oldSchemaHash, new_schema_hash: x.newSchemaHash },
  proposed_class: x.proposedClass as ConnectionChange['proposed_class'],
});

const countsOf = (changes: readonly McpToolChange[]): ChangeCounts => ({
  pending_changes: changes.length,
  paused_tools: changes.filter((x) => x.paused).length,
});

/**
 * Pending-change counts per connection id, from registry GetMcpServerChanges for each connection
 * of a custom server. Connections of listed connectors are skipped (never reviewed). A failed
 * lookup counts as zero and is logged with the connection id only.
 */
export async function changeCounts(
  c: Ctx,
  connections: readonly ToolConnection[],
): Promise<Map<string, ChangeCounts>> {
  const bound = connections.filter(
    (x) => x.mcpServerId !== '' && x.authKind !== LISTED_AUTH_KIND && x.status === 'active',
  );
  const entries = await Promise.all(
    bound.map(async (x): Promise<[string, ChangeCounts]> => {
      try {
        const r = await c.tools.getMcpServerChanges({ userId: c.userId, connectionId: x.id });
        return [x.id, countsOf(r.changes)];
      } catch (err) {
        c.logger?.warn({ connectionId: x.id, err }, 'pending change lookup failed');
        return [x.id, countsOf([])];
      }
    }),
  );
  return new Map(entries);
}

/** Answer a failed registry call: listed server 409, unknown connection or server 404, else shared. */
function failChanges(res: ServerResponse, err: unknown): void {
  if (err instanceof ConnectError && err.rawMessage === LISTED_NOT_REVIEWABLE) {
    return sendError(
      res,
      HTTP_CONFLICT,
      'listed_connection_not_reviewable',
      'tools of a listed connector are not reviewed',
    );
  }
  if (err instanceof ConnectError && err.code === Code.NotFound) {
    return sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
  }
  failRegistry(res, err);
}

/** The caller's connection `id`, or undefined after answering 404. */
async function ownConnection(c: Ctx, id: string): Promise<ToolConnection | undefined> {
  const r = await c.tools.listConnections({ userId: c.userId });
  const conn = r.connections.find((x) => x.id === id);
  if (conn === undefined) sendError(c.res, HTTP_NOT_FOUND, 'not_found', 'not found');
  return conn;
}

async function getChanges(c: Ctx, id: string): Promise<void> {
  try {
    const conn = await ownConnection(c, id);
    if (conn === undefined) return;
    if (conn.authKind === LISTED_AUTH_KIND) {
      return failChanges(c.res, new ConnectError(LISTED_NOT_REVIEWABLE, Code.FailedPrecondition));
    }
    const r = await c.tools.getMcpServerChanges({ userId: c.userId, connectionId: id });
    const out: ConnectionChangesResponse = {
      server_id: r.serverId,
      schema_hash: r.schemaHash,
      changes: r.changes.map(toChange),
    };
    sendJson(c.res, HTTP_OK, out);
  } catch (err) {
    failChanges(c.res, err);
  }
}

async function approve(c: Ctx, id: string): Promise<void> {
  const body = await parseBody(c, ApproveChangesRequest);
  if (body === undefined) return;
  try {
    const { serverId } = await c.tools.getMcpServerChanges({ userId: c.userId, connectionId: id });
    const r = await c.tools.approveMcpServerChange({
      ...{ userId: c.userId, serverId, riskClasses: body.risk_classes },
      expectedSchemaHash: body.expected_schema_hash,
    });
    const out: RegisterConnectorResponse = { id: r.id, tools: r.tools.map(toRef) };
    sendJson(c.res, HTTP_OK, out);
  } catch (err) {
    failChanges(c.res, err);
  }
}

/**
 * Handle `GET /v1/connections/:id/changes` and `POST /v1/connections/:id/changes/approve`.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when no change route matches.
 */
export function dispatchConnectionChanges(
  deps: ConnectorsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isConnectionChangesRoute(req.method, path)) return null;
  if (deps.toolAdmin === undefined) {
    sendError(res, HTTP_UNAVAILABLE, 'tool_admin_unavailable', 'tool admin unavailable');
    return Promise.resolve();
  }
  const id = (APPROVE_PATH.exec(path) ?? CHANGES_PATH.exec(path))?.[1] ?? '';
  if (!ULID.test(id)) {
    sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid id');
    return Promise.resolve();
  }
  const c = { userId, req, res, tools: deps.toolAdmin, pool: deps.pool, logger: deps.logger };
  return req.method === 'GET' ? getChanges(c, id) : approve(c, id);
}
