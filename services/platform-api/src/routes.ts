import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { AuthError, applyCors, sendError, sendJson } from '@magnet/service-kit';
import { BOOTSTRAP_PATH, handleBootstrap } from './agent-bootstrap.js';
import { AGENT_ARCHIVE_PATH, archiveAgent } from './agent-archive.js';
import { AGENT_UNARCHIVE_PATH, unarchiveAgent } from './agent-unarchive.js';
import { DEFAULT_AGENT_PATH, dispatchDefaultAgent } from './agent-default.js';
import { createAgent } from './agent-create.js';
import { AGENT_HANDLE_PATH, putAgentHandle } from './agent-handle.js';
import { AGENT_PERMANENT_PATH, deleteAgentPermanently } from './agent-delete.js';
import { AGENT_MODEL_PATH, putAgentModel } from './agent-model.js';
import { AGENT_EFFORT_PATH, putAgentEffort } from './agent-effort.js';
import { getAgentRoute, listAgents } from './agent-read.js';
import { dispatchAgentMemory } from './agent-memory.js';
import { dispatchAgentPins } from './agent-pins.js';
import { dispatchAgentToolPermissions } from './agent-tool-permissions.js';
import { dispatchAgentDelegates } from './agent-delegates.js';
import { dispatchSubAgents } from './sub-agents.js';
import { dispatchDevelopment } from './development.js';
import { dispatchPlanGate } from './plan-gate.js';
import { dispatchPlans } from './plans.js';
import { dispatchAgentTools } from './agent-tools.js';
import { patchAgentProfile } from './agent-profile.js';
import { AGENT_NOTIFICATIONS_PATH, handleAgentNotifications } from './agent-notifications.js';
import { dispatchAgentSpend } from './agent-budget.js';
import { AGENT_USAGE_PATH } from './agent-usage.js';
import { AccountGateError } from './account-gate.js';
import { authenticate, freshStepUp } from './route-auth.js';
import type { Caller } from './route-auth.js';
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
import { listThreadEvents, listThreadPage } from './events.js';
import { sendMe } from './me.js';
import { MODELS_PATH, listModels } from './models.js';
import { handleDecisionProviders, isDecisionProvidersRoute } from './decision-providers.js';
import { handleModelProviders, isModelProviderRoute } from './model-providers.js';
import { parseLimit } from './paging.js';
import { parseHistoryPaging } from './thread-paging.js';
import { dispatchUserSettings, isFeatureRoute, isUserSettingsRoute } from './route-match.js';
import { handleRoomPause, isRoomPauseRoute } from './room-pauses.js';
import { handleRooms, isRoomRoute } from './rooms.js';
import { handleAccountErasure, isAccountErasureRoute } from './account-erasure.js';
import { handleRoutineGrant, isRoutineGrantRoute } from './routine-grants.js';
import { handleRoutines, isRoutineRoute } from './routines.js';
import { handleSharedFiles, isSharedFilesRoute, rawPath } from './shared-files.js';
import { dispatchTaskCancel, isTaskCancelRoute } from './task-cancel.js';
import type { RoutesDeps } from './routes-deps.js';
import {
  AGENT_THREADS_PATH,
  listAgentThreads,
  parseIncludeArchived,
  parseThreadsLimit,
} from './threads.js';

export { ME_PROVIDERS_TIMEOUT_MS } from './me.js';

export type { RoutesDeps, Verifier } from './routes-deps.js';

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
  const history = parseHistoryPaging(q);
  if (typeof history === 'string') return badRequest(res, history);
  if (history !== null) {
    const { before, messages } = history;
    const page = await listThreadPage(deps.pool, c.userId, threadId, before, messages);
    return sendJson(res, HTTP_OK, page);
  }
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
  const includeArchived = parseIncludeArchived(q.get('include_archived'));
  if (includeArchived === undefined) return badRequest(res, 'invalid_include_archived');
  const page = { limit, includeArchived };
  const threads = await listAgentThreads(deps.pool, c.userId, agentId, page);
  sendJson(res, HTTP_OK, { threads });
}

/** The POST paths that create an agent: the create route and the first-agent bootstrap retry. */
function isAgentCreatePath(path: string): boolean {
  return path === AGENTS_PATH || path === BOOTSTRAP_PATH;
}

function isAgentPutPath(path: string): boolean {
  const patterns = [AGENT_MODEL_PATH, AGENT_EFFORT_PATH, AGENT_HANDLE_PATH];
  return path === DEFAULT_AGENT_PATH || patterns.some((p) => p.test(path));
}

function isRoute(req: IncomingMessage, path: string): boolean {
  if (isAdminRoute(req.method, path) || isTaskCancelRoute(req.method, path)) return true;
  if (isFeatureRoute(req.method, path) || isUserSettingsRoute(req.method, path)) return true;
  if (AGENT_NOTIFICATIONS_PATH.test(path)) return req.method === 'GET' || req.method === 'PUT';
  if (req.method === 'PUT') return isAgentPutPath(path);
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

function dispatchAgentPut(
  deps: RoutesDeps,
  c: Caller,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  const model = AGENT_MODEL_PATH.exec(path);
  if (model !== null) return putAgentModel(deps, c.userId, model[1] ?? '', req, res);
  const effort = AGENT_EFFORT_PATH.exec(path);
  if (effort !== null) return putAgentEffort(deps, c.userId, effort[1] ?? '', req, res);
  const handle = AGENT_HANDLE_PATH.exec(path);
  if (handle !== null) return putAgentHandle(deps, c.userId, handle[1] ?? '', req, res);
  return null;
}

/**
 * Handle the create-agent, PUT agent-model, PUT agent-effort, PUT agent-handle, PATCH agent, DELETE (archive) agent, POST unarchive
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
  const put = req.method === 'PUT' ? dispatchAgentPut(deps, c, req, path, res) : null;
  if (put !== null) return put;
  const archive = req.method === 'DELETE' ? AGENT_ARCHIVE_PATH.exec(path) : null;
  if (archive !== null) return archiveAgent(deps, c.userId, archive[1] ?? '', q, res);
  const unarchive = req.method === 'POST' ? AGENT_UNARCHIVE_PATH.exec(path) : null;
  if (unarchive !== null) return unarchiveAgent(deps, c.userId, unarchive[1] ?? '', q, res);
  const purge = req.method === 'DELETE' ? AGENT_PERMANENT_PATH.exec(path) : null;
  if (purge !== null) return deleteAgentPermanently(deps, c.userId, purge[1] ?? '', res);
  const profile = req.method === 'PATCH' ? AGENT_PATH.exec(path) : null;
  if (profile !== null) return patchAgentProfile(deps, c.userId, profile[1] ?? '', req, res);
  const decision = DECISION_PATH.exec(path);
  if (decision !== null) return decideApproval(deps, c.userId, decision[1] ?? '', req, res);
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

/** Route to the routine grant handler, or null when the request is not a grant route. */
function dispatchRoutineGrant(
  deps: RoutesDeps,
  c: Caller,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  return isRoutineGrantRoute(req.method, path) ? handleRoutineGrant(deps, c, req, path, res) : null;
}

/** Route to the account erasure handler, or null when the request is not an erasure route. */
function dispatchAccountErasure(
  deps: RoutesDeps,
  c: Caller,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  return isAccountErasureRoute(req.method, path) ? handleAccountErasure(deps, c, req, res) : null;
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
    return handleComputerSettings(deps, c, path, req, res);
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
    dispatchUserSettings(deps, c.userId, req, path, res, freshStepUp(deps, c)) ??
    dispatchTaskCancel(deps, c.userId, req, path, res) ??
    dispatchAgentToolPermissions(deps, c.userId, req, path, res) ??
    dispatchAgentTools(deps, c.userId, req, path, res) ??
    dispatchAgentDelegates(deps, c.userId, req, path, res) ??
    dispatchSubAgents(deps, c.userId, req, path, res) ??
    dispatchPlanGate(deps, c, req, path, res) ??
    dispatchDevelopment(deps, c, req, path, res) ??
    dispatchPlans(deps, c.userId, req, path, res) ??
    dispatchAgentPins(deps, c.userId, req, path, res) ??
    dispatchDefaultAgent(deps, c.userId, req, path, res) ??
    dispatchRoutineGrant(deps, c, req, path, res) ??
    dispatchAccountErasure(deps, c, req, path, res) ??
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
  if (isAdminRoute(req.method, path)) return handleAdmin(deps, c, req, path, q, res);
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
      caller = await authenticate(deps, req, path);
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
