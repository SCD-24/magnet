import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  CompleteListedRequest,
  EnableWriteRequest,
  StartListedRequest,
} from '@magnet/api-contract';
import type {
  CompleteListedResponse,
  EnableWriteResponse,
  ListedConnectorItem,
  StartListedResponse,
} from '@magnet/api-contract';
import type { ListedConnector, OAuthFlow, ToolAdmin, ToolConnection } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import {
  HTTP_BAD_REQUEST,
  HTTP_OK,
  HTTP_UNAVAILABLE,
  HTTP_UNPROCESSABLE,
  failRegistry,
  parseBody,
} from './connector-shared.js';
import type { Ctx } from './connector-shared.js';
import { sendUpstreamError } from './upstream-errors.js';

/** Path of the listed connector catalogue (GET). */
export const LISTED_PATH = '/v1/connectors/listed';
/** Path of starting a read-only OAuth sign-in to a listed connector (POST). */
export const LISTED_START_PATH = '/v1/connectors/listed/start';
/** Path the web app's `/oauth/callback` page posts the provider's `state` and `code` to (POST). */
export const LISTED_COMPLETE_PATH = '/v1/connectors/listed/complete';
/** Path of starting the OAuth sign-in that grants write scopes on a connection (POST). */
export const LISTED_ENABLE_WRITE_PATH = '/v1/connectors/listed/enable-write';

const POST_PATHS = new Set([LISTED_START_PATH, LISTED_COMPLETE_PATH, LISTED_ENABLE_WRITE_PATH]);
const HTTP_NOT_FOUND = 404;
/** Auth kind of a connection signed in through the broker's OAuth flow. */
const OAUTH_AUTH_KIND = 'oauth';

/** The oauth-broker OAuth flow client. */
export type Flow = Client<typeof OAuthFlow>;

/** Dependencies of the listed connector routes. */
export interface ConnectorsListedDeps {
  pool: pg.Pool;
  /** Tool registry client; absent when TOOL_REGISTRY_URL is unset (routes answer 503). */
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
  /** oauth-broker OAuthFlow client; absent when OAUTH_BROKER_URL is unset (POST routes answer 503). */
  oauthFlow?: Flow | undefined;
  /** Receives ids and step names only, never a state, code or token. */
  logger?: Logger | undefined;
}

/** One request to a listed connector route that talks to the broker. */
type FlowCtx = Ctx & { flow: Flow };

/** Fixed answer per broker message; the broker's own text is never sent. */
const BROKER_BY_MESSAGE: Record<string, [number, string, string]> = {
  state_invalid_or_expired: [
    HTTP_BAD_REQUEST,
    'authorization_invalid',
    'the sign-in is invalid or expired; start again',
  ],
  token_exchange_refused: [
    HTTP_BAD_REQUEST,
    'authorization_refused',
    'the provider refused the sign-in; start again',
  ],
  listed_connector_not_configured: [
    HTTP_UNPROCESSABLE,
    'listed_connector_not_configured',
    'this connector cannot sign in yet',
  ],
};

/** Broker refusals answered with one fixed 400 when the message is not known. */
const BROKER_REFUSALS = new Set([
  Code.FailedPrecondition,
  Code.InvalidArgument,
  Code.NotFound,
  Code.PermissionDenied,
]);

/** Answer a failed broker call: fixed text for refusals, else 502 / 503 `oauth_broker_unavailable`. */
function failBroker(res: ServerResponse, err: unknown): void {
  if (!(err instanceof ConnectError))
    return sendUpstreamError(res, err, 'oauth_broker_unavailable');
  const mapped = BROKER_BY_MESSAGE[err.rawMessage];
  if (mapped !== undefined) return sendError(res, ...mapped);
  if (!BROKER_REFUSALS.has(err.code))
    return sendUpstreamError(res, err, 'oauth_broker_unavailable');
  sendError(
    res,
    HTTP_BAD_REQUEST,
    'authorization_failed',
    'the authorization could not be completed',
  );
}

/** Answer a refusal; always undefined so callers can return it as "answered". */
function refuse(c: Ctx, status: number, code: string, message: string): undefined {
  sendError(c.res, status, code, message);
  return undefined;
}

/**
 * Whether a request is one of the listed connector routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isConnectorsListedRoute(method: string | undefined, path: string): boolean {
  if (path === LISTED_PATH) return method === 'GET';
  return POST_PATHS.has(path) && method === 'POST';
}

const toListed = (x: ListedConnector): ListedConnectorItem => ({
  ...{ id: x.id, name: x.name, tool_prefix: x.toolPrefix, endpoint: x.endpoint },
  ...{ read_scopes: x.readScopes, write_scopes: x.writeScopes },
  tools: x.tools.map((t) => ({
    ...{ name: t.name, toolset: t.toolset, description: t.description },
    risk_class: t.riskClass as ListedConnectorItem['tools'][number]['risk_class'],
  })),
});

async function listListed(c: Ctx): Promise<void> {
  try {
    const r = await c.tools.listListedConnectors({ userId: c.userId });
    sendJson(c.res, HTTP_OK, r.connectors.map(toListed));
  } catch (err) {
    failRegistry(c.res, err);
  }
}

/** Whether `x` is an active, unbound OAuth connection started for listed connector `listedId`. */
const isOpenFor = (x: ToolConnection, listedId: string): boolean =>
  x.authKind === OAUTH_AUTH_KIND &&
  x.provider === listedId &&
  x.status === 'active' &&
  x.mcpServerId === '';

/**
 * The connection to sign in for `listed`: the caller's open one for it, else a new record
 * (`auth_kind` `oauth`, `provider` the listed id, host the endpoint's). Undefined after answering.
 */
async function listedConnection(c: Ctx, listed: ListedConnector): Promise<string | undefined> {
  try {
    const r = await c.tools.listConnections({ userId: c.userId });
    const open = r.connections.find((x) => isOpenFor(x, listed.id));
    if (open !== undefined) return open.id;
    const row = await c.tools.createConnection({
      ...{ userId: c.userId, name: listed.name, authKind: OAUTH_AUTH_KIND },
      host: new URL(listed.endpoint).hostname.toLowerCase(),
      ...{ provider: listed.id, scopes: listed.readScopes, vaultRef: '' },
    });
    return row.id;
  } catch (err) {
    failRegistry(c.res, err);
    return undefined;
  }
}

/** The listed connector `id` from the catalogue; undefined after answering 404 or the failure. */
async function findListed(c: Ctx, id: string): Promise<ListedConnector | undefined> {
  try {
    const r = await c.tools.listListedConnectors({ userId: c.userId });
    const listed = r.connectors.find((x) => x.id === id);
    return listed ?? refuse(c, HTTP_NOT_FOUND, 'not_found', 'unknown listed connector');
  } catch (err) {
    failRegistry(c.res, err);
    return undefined;
  }
}

/** Broker StartAuthorization for the caller; the authorize URL, or undefined after answering. */
async function authorizeUrl(
  c: FlowCtx,
  connectionId: string,
  listedId: string,
  write: boolean,
): Promise<string | undefined> {
  try {
    const r = await c.flow.startAuthorization({ userId: c.userId, connectionId, listedId, write });
    return r.authorizeUrl;
  } catch (err) {
    failBroker(c.res, err);
    return undefined;
  }
}

/** Start a read-only sign-in: find the listed connector, get or create the connection, ask the broker. */
async function start(c: FlowCtx): Promise<void> {
  const body = await parseBody(c, StartListedRequest);
  if (body === undefined) return;
  const listed = await findListed(c, body.listed_id);
  if (listed === undefined) return;
  const connectionId = await listedConnection(c, listed);
  if (connectionId === undefined) return;
  const url = await authorizeUrl(c, connectionId, listed.id, false);
  if (url === undefined) return;
  const out: StartListedResponse = { authorize_url: url, connection_id: connectionId };
  sendJson(c.res, HTTP_OK, out);
}

/**
 * Register the listed connector's server for the connection the broker named, unless one is
 * already bound (a write upgrade). False after answering 404 or the registry failure.
 */
async function bindListed(c: Ctx, connectionId: string, listedId: string): Promise<boolean> {
  try {
    const r = await c.tools.listConnections({ userId: c.userId });
    const conn = r.connections.find((x) => x.id === connectionId);
    if (conn === undefined) return refuse(c, HTTP_NOT_FOUND, 'not_found', 'not found') ?? false;
    if (conn.mcpServerId === '') {
      await c.tools.connectListed({ userId: c.userId, listedId, connectionId });
    }
    return true;
  } catch (err) {
    c.logger?.warn({ connectionId, listedId, step: 'connect_listed' }, 'listed connect failed');
    failRegistry(c.res, err);
    return false;
  }
}

/** Complete a sign-in: the user is the token's, the connection is the one the broker returns. */
async function complete(c: FlowCtx): Promise<void> {
  const body = await parseBody(c, CompleteListedRequest);
  if (body === undefined) return;
  let done: { connectionId: string; listedId: string; write: boolean };
  try {
    done = await c.flow.completeAuthorization({ ...body, userId: c.userId });
  } catch (err) {
    return failBroker(c.res, err);
  }
  if (!(await bindListed(c, done.connectionId, done.listedId))) return;
  const { connectionId, listedId, write } = done;
  c.logger?.info({ connectionId, listedId, write }, 'listed connector authorized');
  const out: CompleteListedResponse = { connection_id: connectionId, write };
  sendJson(c.res, HTTP_OK, out);
}

/**
 * The listed id of the caller's active connection `id`, from the server bound to it. Undefined
 * after answering 404 (not the caller's), 422 `connection_not_listed` or the registry failure.
 */
async function ownedListedId(c: Ctx, id: string): Promise<string | undefined> {
  try {
    const [conns, srvs] = await Promise.allSettled([
      c.tools.listConnections({ userId: c.userId }),
      c.tools.listMcpServers({ userId: c.userId }),
    ]);
    // The lists are read together; failures keep the serial order (connections, 404, servers).
    if (conns.status === 'rejected') throw conns.reason;
    const conn = conns.value.connections.find((x) => x.id === id && x.status === 'active');
    if (conn === undefined) return refuse(c, HTTP_NOT_FOUND, 'not_found', 'not found');
    if (srvs.status === 'rejected') throw srvs.reason;
    const s = srvs.value;
    const bound = conn.mcpServerId === '' ? undefined : conn.mcpServerId;
    const listedId = s.servers.find((x) => x.id === bound)?.listedId ?? '';
    if (listedId !== '') return listedId;
    const text = 'the connection is not a connected listed connector';
    return refuse(c, HTTP_UNPROCESSABLE, 'connection_not_listed', text);
  } catch (err) {
    failRegistry(c.res, err);
    return undefined;
  }
}

/** Start the sign-in granting write scopes; the broker's complete then sets `write_enabled`. */
async function enableWrite(c: FlowCtx): Promise<void> {
  const body = await parseBody(c, EnableWriteRequest);
  if (body === undefined) return;
  const listedId = await ownedListedId(c, body.connection_id);
  if (listedId === undefined) return;
  const url = await authorizeUrl(c, body.connection_id, listedId, true);
  if (url === undefined) return;
  const out: EnableWriteResponse = { authorize_url: url };
  sendJson(c.res, HTTP_OK, out);
}

/**
 * Handle the listed connector routes: `GET /v1/connectors/listed` (the catalogue),
 * `POST /v1/connectors/listed/start`, `POST /v1/connectors/listed/complete` and
 * `POST /v1/connectors/listed/enable-write`. The user id sent upstream is always the caller's.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when no listed connector route matches.
 */
export function dispatchConnectorsListed(
  deps: ConnectorsListedDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isConnectorsListedRoute(req.method, path)) return null;
  if (deps.toolAdmin === undefined) {
    sendError(res, HTTP_UNAVAILABLE, 'tool_admin_unavailable', 'tool admin unavailable');
    return Promise.resolve();
  }
  const c = { userId, req, res, tools: deps.toolAdmin, pool: deps.pool, logger: deps.logger };
  if (path === LISTED_PATH) return listListed(c);
  if (deps.oauthFlow === undefined) {
    sendError(res, HTTP_UNAVAILABLE, 'oauth_unavailable', 'oauth broker unavailable');
    return Promise.resolve();
  }
  const fc = { ...c, flow: deps.oauthFlow };
  if (path === LISTED_START_PATH) return start(fc);
  return path === LISTED_COMPLETE_PATH ? complete(fc) : enableWrite(fc);
}
