import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import type { Client } from '@connectrpc/connect';
import { AuthError, applyCors, createBearerVerifier, sendJson } from '@magnet/service-kit';
import type { Agents, ChannelLinks, PolicyGuard, UserDirectory } from '@magnet/guard-proto';
import type pg from 'pg';
import { APPROVALS_PATH, DECISION_PATH, decideApproval, listApprovals } from './approvals.js';
import { handleChannel, isChannelRoute } from './channels.js';
import { listThreadEvents } from './events.js';

/** Bearer verifier used by routes and the stream. */
export type Verifier = Pick<ReturnType<typeof createBearerVerifier>, 'verify'>;

/** Dependencies of {@link createRoutes}. */
export interface RoutesDeps {
  verifier: Verifier;
  userDirectory: Client<typeof UserDirectory>;
  agents: Client<typeof Agents>;
  pool: pg.Pool;
  webOrigin: string;
  /** Policy Guard client; absent in dev, approval decisions then answer 502. */
  guard?: Client<typeof PolicyGuard> | undefined;
  /** Registry ChannelLinks client; absent in dev, channel routes then answer 503. */
  channels?: Client<typeof ChannelLinks> | undefined;
}

interface Caller {
  userId: string;
  username: string;
  defaultAgentId: string;
  acr?: string | undefined;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
/** Default page size for list endpoints. */
export const DEFAULT_LIMIT = 50;
/** Maximum page size for event lists. */
export const MAX_LIMIT = 200;
/** Maximum page size for agent lists (registry cap). */
export const MAX_AGENT_LIMIT = 100;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const EVENTS_PATH = /^\/v1\/threads\/([^/]+)\/events$/;
const BASE = 'http://localhost';

function parseLimit(raw: string | null, max: number): number | undefined {
  if (raw === null) return DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) return undefined;
  return Math.min(Number(raw), max);
}

async function authenticate(deps: RoutesDeps, req: IncomingMessage): Promise<Caller> {
  const id = await deps.verifier.verify(req.headers.authorization);
  const user = await deps.userDirectory.ensureUser({
    issuer: id.issuer,
    subject: id.subject,
    preferredUsername: id.preferredUsername,
  });
  const { userId, username, defaultAgentId } = user;
  return { userId, username, defaultAgentId, acr: id.acr };
}

function badRequest(res: ServerResponse, error: string): void {
  sendJson(res, HTTP_BAD_REQUEST, { error });
}

async function listAgents(
  deps: RoutesDeps,
  c: Caller,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  const limit = parseLimit(q.get('limit'), MAX_AGENT_LIMIT);
  if (limit === undefined) return badRequest(res, 'invalid_limit');
  const page = await deps.agents.listAgents({
    userId: c.userId,
    pageSize: limit,
    pageToken: q.get('pageToken') ?? '',
  });
  const agents = page.agents.map((a) => ({
    id: a.id,
    handle: a.handle,
    status: a.status,
    modelClass: a.modelClass,
  }));
  sendJson(res, HTTP_OK, { agents, nextPageToken: page.nextPageToken });
}

async function threadEvents(
  deps: RoutesDeps,
  c: Caller,
  threadId: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  const limit = parseLimit(q.get('limit'), MAX_LIMIT);
  const after = q.get('after');
  if (!ULID.test(threadId)) return badRequest(res, 'invalid_thread_id');
  if (after !== null && !ULID.test(after)) return badRequest(res, 'invalid_after');
  if (limit === undefined) return badRequest(res, 'invalid_limit');
  const events = await listThreadEvents(deps.pool, c.userId, threadId, after, limit);
  const last = events[events.length - 1];
  const nextAfter = events.length === limit && last !== undefined ? last.id : null;
  sendJson(res, HTTP_OK, { events, nextAfter });
}

function isRoute(req: IncomingMessage, path: string): boolean {
  if (isChannelRoute(req.method, path)) return true;
  if (req.method === 'POST') return DECISION_PATH.test(path);
  const known =
    path === '/v1/me' || path === '/v1/agents' || path === APPROVALS_PATH || EVENTS_PATH.test(path);
  return req.method === 'GET' && known;
}

async function dispatch(
  deps: RoutesDeps,
  c: Caller,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const q = new URL(req.url ?? '/', BASE).searchParams;
  if (isChannelRoute(req.method, path)) return handleChannel(deps, c, req, path, res);
  const decision = DECISION_PATH.exec(path);
  if (decision !== null) return decideApproval(deps, decision[1] ?? '', req, res);
  if (path === APPROVALS_PATH) return listApprovals(deps, c.userId, q, res);
  if (path === '/v1/me') {
    const { userId, username, defaultAgentId } = c;
    return sendJson(res, HTTP_OK, { userId, username, defaultAgentId: defaultAgentId || null });
  }
  if (path === '/v1/agents') return listAgents(deps, c, q, res);
  const m = EVENTS_PATH.exec(path);
  return threadEvents(deps, c, m?.[1] ?? '', q, res);
}

/** Methods advertised on CORS preflight (channel routes use PUT and DELETE). */
const CORS_METHODS = 'GET,POST,PUT,DELETE,OPTIONS';

/**
 * Build the platform-api HTTP request listener (CORS, bearer auth, /v1 routes).
 * @param deps - verifier, registry clients, pool and allowed web origin.
 */
export function createRoutes(deps: RoutesDeps): RequestListener {
  return async (req, res) => {
    if (applyCors(req, res, deps.webOrigin, CORS_METHODS)) return;
    const url = new URL(req.url ?? '/', BASE);
    if (!isRoute(req, url.pathname)) return sendJson(res, HTTP_NOT_FOUND, { error: 'not_found' });
    let caller: Caller;
    try {
      caller = await authenticate(deps, req);
    } catch (err) {
      if (!(err instanceof AuthError)) throw err;
      return sendJson(res, HTTP_UNAUTHORIZED, { error: 'unauthorized' });
    }
    await dispatch(deps, caller, req, url.pathname, res);
  };
}
