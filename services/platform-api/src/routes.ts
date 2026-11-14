import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import type { Client } from '@connectrpc/connect';
import {
  AuthError,
  applyCors,
  createBearerVerifier,
  sendError,
  sendJson,
} from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type {
  AgentAdmin,
  Agents,
  ChannelLinks,
  Computer,
  MemoryAdmin,
  ModelGateway,
  PolicyGuard,
  ProviderConnections,
  ToolAdmin,
  UserDirectory,
} from '@magnet/guard-proto';
import type pg from 'pg';
import { BOOTSTRAP_PATH, handleBootstrap } from './agent-bootstrap.js';
import { AGENT_ARCHIVE_PATH, archiveAgent } from './agent-archive.js';
import { AGENT_UNARCHIVE_PATH, unarchiveAgent } from './agent-unarchive.js';
import { DEFAULT_AGENT_PATH, dispatchDefaultAgent } from './agent-default.js';
import { createAgent } from './agent-create.js';
import { AGENT_PERMANENT_PATH, deleteAgentPermanently } from './agent-delete.js';
import { AGENT_MODEL_PATH, putAgentModel } from './agent-model.js';
import { getAgentRoute, listAgents } from './agent-read.js';
import { dispatchAgentMemory } from './agent-memory.js';
import { dispatchAgentToolPermissions } from './agent-tool-permissions.js';
import { dispatchAgentDelegates } from './agent-delegates.js';
import { dispatchSubAgents } from './sub-agents.js';
import { dispatchAgentTools } from './agent-tools.js';
import { patchAgentProfile } from './agent-profile.js';
import { AGENT_NOTIFICATIONS_PATH, handleAgentNotifications } from './agent-notifications.js';
import { dispatchAgentSpend } from './agent-budget.js';
import { AGENT_USAGE_PATH } from './agent-usage.js';
import { AccountGateError } from './account-gate.js';
import { authenticate } from './route-auth.js';
import type { AuthDeps, Caller } from './route-auth.js';
import { handleAdmin, isAdminCaller, isAdminRoute } from './admin-routes.js';
import { sendAuthError } from './auth-unavailable.js';
import {
  AGENT_APPROVALS_PATH,
  APPROVALS_PATH,
  DECISION_PATH,
  decideApproval,
  listAgentApprovals,
  listApprovals,
} from './approvals.js';
import { handleChannel, isChannelRoute } from './channels.js';
import { handleComputerControl, isComputerControlRoute, withLiveView } from './computer-control.js';
import { handleComputer, isComputerRoute } from './computer.js';
import { handleComputerOwnDelete } from './computer-own.js';
import { handleComputerPackages, isComputerPackagesRoute } from './computer-packages.js';
import { handleComputerSettings, isComputerSettingsRoute } from './computer-settings.js';
import { listThreadEvents } from './events.js';
import { sendMe } from './me.js';
import { MODELS_PATH, listModels } from './models.js';
import { handleDecisionProviders, isDecisionProvidersRoute } from './decision-providers.js';
import { handleModelProviders, isModelProviderRoute } from './model-providers.js';
import { parseLimit } from './paging.js';
import { dispatchUserSettings, isFeatureRoute, isUserSettingsRoute } from './route-match.js';
import { handleRoomPause, isRoomPauseRoute } from './room-pauses.js';
import { handleRooms, isRoomRoute } from './rooms.js';
import { handleRoutines, isRoutineRoute } from './routines.js';
import { handleSharedFiles, isSharedFilesRoute, rawPath } from './shared-files.js';
import { dispatchTaskCancel, isTaskCancelRoute } from './task-cancel.js';
import type { SecretsDeps } from './secrets.js';
import type { SharedFilesService } from './shared-files.js';
import { AGENT_THREADS_PATH, listAgentThreads, parseThreadsLimit } from './threads.js';

export { ME_PROVIDERS_TIMEOUT_MS } from './me.js';

/** Bearer verifier used by routes and the stream. */
export type Verifier = Pick<ReturnType<typeof createBearerVerifier>, 'verify'>;

/** Dependencies of {@link createRoutes}. */
export interface RoutesDeps extends SecretsDeps {
  verifier: Verifier;
  userDirectory: Client<typeof UserDirectory>;
  /** EnsureUser cache (see route-auth); absent means every request calls EnsureUser. */
  userCache?: AuthDeps['userCache'];
  agents: Client<typeof Agents>;
  pool: pg.Pool;
  webOrigin: string;
  /** Policy Guard client; absent in dev, approval decisions then answer 502. */
  guard?: Client<typeof PolicyGuard> | undefined;
  /** Registry ChannelLinks client; absent in dev, channel routes then answer 503. */
  channels?: Client<typeof ChannelLinks> | undefined;
  /** Registry AgentAdmin client; absent without REGISTRY_MTLS_URL, model route then answers 503. */
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
  /** ModelGateway client; absent when MODEL_GATEWAY_URL is unset, /v1/models then answers 503. */
  models?: Client<typeof ModelGateway> | undefined;
  /** ProviderConnections client; absent when MODEL_GATEWAY_URL is unset (routes answer 503). */
  providerConnections?: Client<typeof ProviderConnections> | undefined;
  /** WEB_SEARCH_PROVIDER; unset means GET /v1/model-providers reports web search as unavailable. */
  webSearchProvider?: string | undefined;
  /** Computer Runtime client; absent when COMPUTER_URL is unset, computer routes then answer 503. */
  computer?: Client<typeof Computer> | undefined;
  /** memory-engine MemoryAdmin client; absent when MEMORY_ENGINE_URL is unset, memory routes then answer 503. */
  memoryAdmin?: Client<typeof MemoryAdmin> | undefined;
  /** Tool registry ToolAdmin client; absent when TOOL_REGISTRY_URL is unset, the agent tools routes then answer 503. */
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
  /** HMAC key of computer view tickets; absent when COMPUTER_TICKET_SECRET is unset (routes answer 503). */
  computerTicketSecret?: string | undefined;
  /** False when no real VM driver is deployed: the computer status says so and tickets answer 503. */
  computerVmsAvailable?: boolean | undefined;
  /** Clock in epoch milliseconds for ticket expiry (tests). */
  now?: (() => number) | undefined;
  /** Shared folder storage; absent without SHARED_FILES_S3_*, /v1/shared-files then answers 503. */
  sharedFiles?: SharedFilesService | undefined;
  /** Deadline for the /v1/me ListConnections call; defaults to `ME_PROVIDERS_TIMEOUT_MS`. */
  providersTimeoutMs?: number | undefined;
  /** Server build (MAGNET_VERSION / MAGNET_BUILT_AT); absent means /v1/me has no `server` field. */
  server?: { version: string; builtAt?: string } | undefined;
  /** Receives warnings the routes cannot answer with. */
  logger?: Logger | undefined;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const AGENTS_PATH = '/v1/agents';
const AGENT_PATH = /^\/v1\/agents\/([^/]+)$/;
const EVENTS_PATH = /^\/v1\/threads\/([^/]+)\/events$/;
const BASE = 'http://localhost';

function badRequest(res: ServerResponse, error: string): void {
  sendError(res, HTTP_BAD_REQUEST, error, error.replace(/_/g, ' '));
}

async function threadEvents(
  deps: RoutesDeps,
  c: Caller,
  threadId: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  const limit = parseLimit(q.get('limit'));
  const after = q.get('after');
  if (!ULID.test(threadId)) return badRequest(res, 'invalid_thread_id');
  if (after !== null && !ULID.test(after)) return badRequest(res, 'invalid_after');
  if (limit === undefined) return badRequest(res, 'invalid_limit');
  const events = await listThreadEvents(deps.pool, c.userId, threadId, after, limit);
  const last = events[events.length - 1];
  const nextAfter = events.length === limit && last !== undefined ? last.id : null;
  sendJson(res, HTTP_OK, { events, nextAfter });
}

async function agentThreads(
  deps: RoutesDeps,
  c: Caller,
  agentId: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  if (!ULID.test(agentId)) return badRequest(res, 'invalid_id');
  const limit = parseThreadsLimit(q.get('limit'));
  if (limit === undefined) return badRequest(res, 'invalid_limit');
  const threads = await listAgentThreads(deps.pool, c.userId, agentId, limit);
  sendJson(res, HTTP_OK, { threads });
}

/** The POST paths that create an agent: the create route and the first-agent bootstrap retry. */
function isAgentCreatePath(path: string): boolean {
  return path === AGENTS_PATH || path === BOOTSTRAP_PATH;
}

function isRoute(req: IncomingMessage, path: string): boolean {
  if (isAdminRoute(req.method, path) || isTaskCancelRoute(req.method, path)) return true;
  if (isFeatureRoute(req.method, path) || isUserSettingsRoute(req.method, path)) return true;
  if (AGENT_NOTIFICATIONS_PATH.test(path)) return req.method === 'GET' || req.method === 'PUT';
  if (req.method === 'PUT') return AGENT_MODEL_PATH.test(path) || path === DEFAULT_AGENT_PATH;
  if (req.method === 'PATCH') return AGENT_PATH.test(path);
  if (req.method === 'DELETE') {
    return AGENT_ARCHIVE_PATH.test(path) || AGENT_PERMANENT_PATH.test(path);
  }
  if (req.method === 'POST') {
    return DECISION_PATH.test(path) || isAgentCreatePath(path) || AGENT_UNARCHIVE_PATH.test(path);
  }
  const known =
    path === '/v1/me' ||
    path === '/v1/agents' ||
    AGENT_PATH.test(path) ||
    AGENT_APPROVALS_PATH.test(path) ||
    AGENT_USAGE_PATH.test(path) ||
    AGENT_THREADS_PATH.test(path) ||
    path === APPROVALS_PATH ||
    path === MODELS_PATH ||
    EVENTS_PATH.test(path);
  return req.method === 'GET' && known;
}

/**
 * Handle the create-agent, PUT agent-model, PATCH agent, DELETE (archive) agent, POST unarchive
 * agent, DELETE permanent agent and approval-decision routes.
 * @param deps - route dependencies.
 * @param c - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param q - query parameters.
 * @param res - response.
 * @returns the handler promise, or null when neither route matches.
 */
function dispatchMutation(
  deps: RoutesDeps,
  c: Caller,
  req: IncomingMessage,
  path: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> | null {
  if (req.method === 'POST' && path === AGENTS_PATH) return createAgent(deps, c.userId, req, res);
  if (req.method === 'POST' && path === BOOTSTRAP_PATH) return handleBootstrap(deps, c, res);
  const model = req.method === 'PUT' ? AGENT_MODEL_PATH.exec(path) : null;
  if (model !== null) return putAgentModel(deps, c.userId, model[1] ?? '', req, res);
  const archive = req.method === 'DELETE' ? AGENT_ARCHIVE_PATH.exec(path) : null;
  if (archive !== null) return archiveAgent(deps, c.userId, archive[1] ?? '', q, res);
  const unarchive = req.method === 'POST' ? AGENT_UNARCHIVE_PATH.exec(path) : null;
  if (unarchive !== null) return unarchiveAgent(deps, c.userId, unarchive[1] ?? '', q, res);
  const purge = req.method === 'DELETE' ? AGENT_PERMANENT_PATH.exec(path) : null;
  if (purge !== null) return deleteAgentPermanently(deps, c.userId, purge[1] ?? '', res);
  const profile = req.method === 'PATCH' ? AGENT_PATH.exec(path) : null;
  if (profile !== null) return patchAgentProfile(deps, c.userId, profile[1] ?? '', req, res);
  const decision = DECISION_PATH.exec(path);
  if (decision !== null) return decideApproval(deps, decision[1] ?? '', req, res);
  return null;
}

/**
 * Handle the read routes; unmatched paths fall through to thread events.
 * @param deps - route dependencies.
 * @param c - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param q - query parameters.
 * @param res - response.
 */
function dispatchRead(
  deps: RoutesDeps,
  c: Caller,
  req: IncomingMessage,
  path: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> | void {
  if (path === APPROVALS_PATH) return listApprovals(deps, c.userId, q, res);
  if (path === '/v1/me') return sendMe(deps, { ...c, isAdmin: isAdminCaller(c) }, res);
  if (path === '/v1/agents') return listAgents(deps, c.userId, q, res);
  if (path === MODELS_PATH) return listModels(deps, c.userId, res);
  const agentApprovals = AGENT_APPROVALS_PATH.exec(path);
  if (agentApprovals !== null) {
    return listAgentApprovals(deps, c.userId, agentApprovals[1] ?? '', req, q, res);
  }
  const threads = AGENT_THREADS_PATH.exec(path);
  if (threads !== null) return agentThreads(deps, c, threads[1] ?? '', q, res);
  const agent = AGENT_PATH.exec(path);
  if (agent !== null) return getAgentRoute(deps, c.userId, agent[1] ?? '', res);
  return threadEvents(deps, c, EVENTS_PATH.exec(path)?.[1] ?? '', q, res);
}

/** Route to the own-computer delete (DELETE) or the computer status and ticket handler. */
function dispatchComputer(
  deps: RoutesDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  if (isComputerPackagesRoute(req.method, path)) {
    return handleComputerPackages(deps, userId, path, req, res);
  }
  if (req.method === 'DELETE') return handleComputerOwnDelete(deps, userId, path, res);
  return handleComputer(deps, userId, path, req.method, res);
}

/** Route to the model-provider, routine, computer and room handlers, or null when none matches. */
function dispatchFeature(
  deps: RoutesDeps,
  c: Caller,
  req: IncomingMessage,
  path: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> | null {
  if (isModelProviderRoute(req.method, path)) {
    return handleModelProviders(deps, c.userId, req, path, res);
  }
  const decide = isDecisionProvidersRoute(req.method, path) ? handleDecisionProviders : null;
  if (decide !== null) return decide(deps, c.userId, req, path, res);
  if (isRoutineRoute(req.method, path)) return handleRoutines(deps, c.userId, req, path, q, res);
  if (isComputerControlRoute(req.method, path)) {
    return handleComputerControl(withLiveView(deps), c.userId, req, path, res);
  }
  if (isComputerSettingsRoute(req.method, path)) {
    return handleComputerSettings(deps, c.userId, path, req, res);
  }
  if (isComputerRoute(req.method, path)) return dispatchComputer(deps, c.userId, req, path, res);
  if (isRoomRoute(req.method, path)) return handleRooms(deps, c, req, path, q, res);
  if (isRoomPauseRoute(req.method, path)) return handleRoomPause(deps, c.userId, path, res);
  return dispatchAgentMemory(deps, c.userId, req, path, q, res);
}

/** Route to the agent-tools and feature handlers, or null when none matches. */
function dispatchRouted(
  deps: RoutesDeps,
  c: Caller,
  req: IncomingMessage,
  path: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> | null {
  return (
    dispatchUserSettings(deps, c.userId, req, path, res) ??
    dispatchTaskCancel(deps, c.userId, req, path, res) ??
    dispatchAgentToolPermissions(deps, c.userId, req, path, res) ??
    dispatchAgentTools(deps, c.userId, req, path, res) ??
    dispatchAgentDelegates(deps, c.userId, req, path, res) ??
    dispatchSubAgents(deps, c.userId, req, path, res) ??
    dispatchDefaultAgent(deps, c.userId, req, path, res) ??
    dispatchFeature(deps, c, req, path, q, res)
  );
}

/**
 * Dispatch an authenticated request to its handler.
 * @param deps - route dependencies.
 * @param c - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 */
async function dispatch(
  deps: RoutesDeps,
  c: Caller,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const q = new URL(req.url ?? '/', BASE).searchParams;
  if (isSharedFilesRoute(req.method, path)) {
    return handleSharedFiles(deps.sharedFiles, c.userId, req, path, q, res);
  }
  if (isChannelRoute(req.method, path)) return handleChannel(deps, c, req, path, res);
  if (isAdminRoute(req.method, path)) return handleAdmin(deps, c, req, path, res);
  const feature = dispatchRouted(deps, c, req, path, q, res);
  if (feature !== null) return feature;
  const spend = dispatchAgentSpend(deps, c.userId, req, path, q, res);
  if (spend !== null) return spend;
  const notifications = AGENT_NOTIFICATIONS_PATH.exec(path);
  if (notifications !== null) {
    return handleAgentNotifications(deps, c.userId, notifications[1] ?? '', req, res);
  }
  const mutation = dispatchMutation(deps, c, req, path, q, res);
  if (mutation !== null) return mutation;
  return dispatchRead(deps, c, req, path, q, res);
}

/** Methods advertised on CORS preflight (channel routes use PUT and DELETE, routines PATCH). */
const CORS_METHODS = 'GET,POST,PUT,PATCH,DELETE,OPTIONS';

/**
 * Build the platform-api HTTP request listener (CORS, bearer auth, /v1 routes).
 * @param deps - verifier, registry clients, pool and allowed web origin.
 */
export function createRoutes(deps: RoutesDeps): RequestListener {
  return async (req, res) => {
    if (applyCors(req, res, deps.webOrigin, CORS_METHODS)) return;
    const url = new URL(req.url ?? '/', BASE);
    // Shared-files paths are matched raw: URL parsing would collapse `%2e%2e` traversal segments.
    const raw = rawPath(req.url);
    const path = isSharedFilesRoute(req.method, raw) ? raw : url.pathname;
    if (!isRoute(req, path)) return sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
    let caller: Caller;
    try {
      caller = await authenticate(deps, req);
    } catch (err) {
      if (err instanceof AccountGateError) {
        return sendError(res, HTTP_FORBIDDEN, err.code, err.message, { error: err.code });
      }
      if (!(err instanceof AuthError)) throw err;
      return sendAuthError(res, err);
    }
    await dispatch(deps, caller, req, path, res);
  };
}
