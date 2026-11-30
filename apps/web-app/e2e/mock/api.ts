import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  STATUS_ACCEPTED,
  STATUS_CONFLICT,
  STATUS_CREATED,
  STATUS_NOT_FOUND,
  STATUS_OK,
  STATUS_UNAUTHORIZED,
  readBody,
  sendJson,
  type Handler,
} from './http.js';
import { handleBudgets, resetBudgets } from './budget.js';
import { handleComputer } from './computer.js';
import { handleLifecycle, isArchived } from './archive.js';
import { recordWrite } from './audit.js';
import { handleCreateAgent } from './created.js';
import { THREAD_EVENTS, consumeFault } from './faults.js';
import { bootstrapOnMe, handleBootstrap } from './bootstrap.js';
import { E2E_APP_BUILT_AT, E2E_APP_VERSION } from './build.js';
import {
  getAgent,
  getAgents,
  getCatalog,
  handlePatchProfile,
  handlePutHandle,
  handlePutModel,
} from './model.js';
import { ACCESS_TOKEN } from './oidc.js';
import { handlePrefs } from './prefs.js';
import {
  handleDevSettings,
  handlePrApproval,
  resetDevSettings,
  resetPrApproval,
} from './prApproval.js';
import { handlePreferences, resetPreferences } from './preferences.js';
import { handleRooms } from './rooms.js';
import { handleRoutines } from './routines.js';
import { handleSecrets } from './secrets.js';
import { handleTools } from './tools.js';
import { handleThreadRoutes } from './threadRoutes.js';
import { isThreadArchived } from './threadStore.js';
import { handleEffortAndFeedback } from './effort.js';
import { handleAgentTemplates } from './agentTemplates.js';
import { handleDevelopment, resetDevelopment } from './development.js';
import { handleDevelopmentStandards } from './developmentStandards.js';
import { historyBody } from './history.js';
import { handlePlans, resetPlans } from './plans.js';
import { handleKnowledge, handleKnowledgeControl, resetKnowledge } from './knowledge.js';
import { handleSetups, resetSetups } from './setups.js';
import { handleSkills } from './skills.js';
import { handleSharedFiles } from './sharedFiles.js';
import { agentOverview } from './usage.js';
import { handleAuthMode, handleWebSearch } from './webSearch.js';
import {
  MESSAGE_EVENT_ID,
  getAgentThreads,
  getApprovals,
  getThreadEvents,
  recordMessage,
} from './thread.js';
import { FIXED_TIME } from './ids.js';

const AGENT_MODEL = /^\/v1\/agents\/([^/]+)\/model$/;
const AGENT_HANDLE = /^\/v1\/agents\/([^/]+)\/handle$/;
const AGENT_ID = /^\/v1\/agents\/([^/:]+)$/;
const AGENT_THREADS = /^\/v1\/agents\/([^/]+)\/threads$/;
const AGENT_MEMORIES = /^\/v1\/agents\/([^/]+)\/memories$/;

let chosenDefaultId: string | undefined;
/** Memories a user added, per agent, newest first. */
const memories = new Map<string, unknown[]>();

/**
 * Forgets a default agent chosen through PUT /v1/me/default-agent and the theme saved through
 * PUT /v1/me/preferences, the setups saved or applied through the setups routes, and the knowledge
 * setting and pins, and the pull-request approval choice and the follow-up settings, and the added
 * agent memories (all are /v1/me or per-agent state, reset together by POST /__mock/reset).
 */
export function resetDefaultAgent(): void {
  chosenDefaultId = undefined;
  resetPreferences();
  resetSetups();
  resetKnowledge();
  resetPlans();
  resetPrApproval();
  resetDevSettings();
  resetDevelopment();
  resetBudgets();
  memories.clear();
}

/** The default agent: the one chosen by PUT while it is still listed, else the first agent. */
function currentDefaultId(): string | undefined {
  const listed = getAgents() as { id: string }[];
  const chosen = listed.find((agent) => agent.id === chosenDefaultId);
  return (chosen ?? listed[0])?.id;
}

function me(): unknown {
  const agentBootstrap = bootstrapOnMe();
  return {
    userId: 'e2e-user-id',
    username: 'e2e-user',
    defaultAgentId: currentDefaultId() ?? null,
    modelProvidersReady: true,
    // Admin so the People page is reachable; no spec relies on a non-admin mock user.
    isAdmin: true,
    agentBootstrap,
    server: { version: E2E_APP_VERSION, builtAt: E2E_APP_BUILT_AT },
  };
}

function listed(url: URL): unknown[] {
  const all = url.searchParams.get('include_archived') === 'true';
  return getAgents().filter((agent) => all || !isArchived(agent as { id: string }));
}

function routes(url: URL): unknown {
  const { pathname } = url;
  const agent = getAgent();
  if (pathname === '/v1/me') return me();
  if (pathname === '/v1/agents') {
    return { agents: listed(url), nextPageToken: null };
  }
  if (pathname === '/v1/models') return getCatalog();
  if (pathname === '/v1/approvals') return { approvals: getApprovals(agent.id), nextAfter: null };
  if (pathname === '/v1/model-providers') return { providers: [] };
  if (pathname === '/v1/channel-identities') return { identities: [], nextPageToken: null };
  const overview = agentOverview(pathname);
  if (overview !== undefined) return overview;
  const threads = AGENT_THREADS.exec(pathname);
  if (threads) return getAgentThreads(decodeURIComponent(threads[1] as string));
  const thread = THREAD_EVENTS.exec(pathname);
  if (thread) {
    return historyBody(getThreadEvents(decodeURIComponent(thread[1] as string)), url);
  }
  return undefined;
}

function handleAgentWrite(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  const model = req.method === 'PUT' ? AGENT_MODEL.exec(pathname) : null;
  const profile = req.method === 'PATCH' ? AGENT_ID.exec(pathname) : null;
  const handle = req.method === 'PUT' ? AGENT_HANDLE.exec(pathname) : null;
  if (model) void handlePutModel(req, res, decodeURIComponent(model[1] as string));
  if (profile) void handlePatchProfile(req, res, decodeURIComponent(profile[1] as string));
  if (handle) void handlePutHandle(req, res, decodeURIComponent(handle[1] as string));
  return Boolean(model ?? profile ?? handle);
}

const LIFECYCLE = {
  agents: getAgents,
  defaultAgentId: currentDefaultId,
};

function respond(res: ServerResponse, url: URL): void {
  const body = routes(url);
  if (body === undefined) sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  else sendJson(res, STATUS_OK, body);
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function setDefault(res: ServerResponse, raw: string): void {
  const id = (parseJson(raw) as { agentId?: string } | undefined)?.agentId;
  const agent = (getAgents() as { id: string }[]).find((a) => a.id === id);
  if (!agent) return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  if (isArchived(agent)) return sendJson(res, STATUS_CONFLICT, { code: 'agent_archived' });
  chosenDefaultId = agent.id;
  sendJson(res, STATUS_OK, { defaultAgentId: agent.id });
}

function handleDefaultAgent(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  if (req.method !== 'PUT' || pathname !== '/v1/me/default-agent') return false;
  void readBody(req).then((raw) => setDefault(res, raw));
  return true;
}

/** Stores a posted message; like ingestion, an archived 1:1 thread refuses it. */
function takeMessage(res: ServerResponse, raw: string): void {
  const body = parseJson(raw);
  const threadId = (body as { threadId?: string } | undefined)?.threadId;
  if (threadId && isThreadArchived(threadId)) {
    return sendJson(res, STATUS_CONFLICT, { code: 'thread_archived' });
  }
  recordMessage(body);
  sendJson(res, STATUS_ACCEPTED, { eventId: MESSAGE_EVENT_ID });
}

function handleMessages(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  if (req.method !== 'POST' || pathname !== '/v1/messages') return false;
  void readBody(req).then((raw) => takeMessage(res, raw));
  return true;
}

/**
 * The routes behind the thread, effort and feedback commands, then the preference and shared file
 * routes, tried as one step.
 */
const handleCommandsAndPrefs: Handler = (req, res, url) =>
  handleThreadRoutes(req, res, url) ||
  handleEffortAndFeedback(req, res, url) ||
  handlePrefs(req, res, url.pathname) ||
  handleSharedFiles(req, res, url);

function addMemory(res: ServerResponse, agentId: string, raw: string): void {
  const kept = memories.get(agentId) ?? [];
  const memory = {
    ...(parseJson(raw) as { kind: string; content: string }),
    id: `e2e-memory-${String(kept.length + 1)}`,
    trust: 'trusted',
    source: 'user',
    version: 1,
    created_at: FIXED_TIME,
    updated_at: FIXED_TIME,
  };
  memories.set(agentId, [memory, ...kept]);
  sendJson(res, STATUS_CREATED, memory);
}

/** GET (one page) and POST of /v1/agents/:id/memories. */
function handleMemories(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  const match = AGENT_MEMORIES.exec(pathname);
  if (!match) return false;
  const agentId = decodeURIComponent(match[1] as string);
  if (req.method === 'POST') void readBody(req).then((raw) => addMemory(res, agentId, raw));
  else sendJson(res, STATUS_OK, { items: memories.get(agentId) ?? [] });
  return true;
}

function handleAgentBootstrap(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): boolean {
  if (req.method !== 'POST' || pathname !== '/v1/agents:bootstrap') return false;
  handleBootstrap(res);
  return true;
}

function handleAgentCreate(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  if (req.method !== 'POST' || pathname !== '/v1/agents') return false;
  const handles = (getAgents() as { handle: string }[]).map((a) => a.handle);
  void handleCreateAgent(req, res, handles);
  return true;
}

function handleRead(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  if (req.method !== 'GET') {
    sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
    return true;
  }
  const fault = consumeFault(url.pathname);
  if (fault && 'status' in fault) sendJson(res, fault.status, fault.body);
  else if (fault) setTimeout(() => respond(res, url), fault.delayMs);
  else respond(res, url);
  return true;
}

/** The rooms routes, which lead a new 2+ agent room with the current default agent. */
const handleRoomsOfMe: Handler = (req, res, url) => handleRooms(req, res, url, currentDefaultId());

/** The follow-up settings routes and the development settings and standards routes. */
const handleDev: Handler = (req, res, url) =>
  handleDevSettings(req, res, url) ||
  handleDevelopment(req, res, url) ||
  handleDevelopmentStandards(req, res, url);

/** The setups and the computer routes, which the dispatch chain tries as one step. */
const handleSetupsAndComputer: Handler = (req, res, url) =>
  handleSetups(req, res, url) || handleComputer(req, res, url);

/** The secrets and the agent memory routes, which the dispatch chain tries as one step. */
const handleSecretsAndMemories: Handler = (req, res, url) =>
  handleSecrets(req, res, url) || handleMemories(req, res, url.pathname);

/**
 * Serves the platform API fixtures; every route requires the stub bearer token. The test-only
 * POST /__mock/knowledge switch sits outside /v1/ and needs no token.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the API.
 */
export const handleApi: Handler = (req, res, url) => {
  if (!url.pathname.startsWith('/v1/')) return handleKnowledgeControl(req, res, url);
  if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}`) {
    sendJson(res, STATUS_UNAUTHORIZED, { code: 'unauthorized' });
    return true;
  }
  recordWrite(req.method, url.pathname);
  if (handleCommandsAndPrefs(req, res, url)) return true;
  if (handlePreferences(req, res, url.pathname) || handlePrApproval(req, res, url)) return true;
  if (handleRoutines(req, res, url) || handleTools(req, res, url.pathname)) return true;
  if (handleAgentTemplates(req, res, url.pathname) || handleSkills(req, res, url.pathname)) {
    return true;
  }
  if (handleSetupsAndComputer(req, res, url) || handleKnowledge(req, res, url)) return true;
  if (handleWebSearch(req, res, url) || handleAuthMode(req, res, url)) return true;
  if (handleSecretsAndMemories(req, res, url) || handlePlans(req, res, url)) return true;
  if (handleMessages(req, res, url.pathname) || handleRoomsOfMe(req, res, url)) return true;
  if (handleAgentWrite(req, res, url.pathname) || handleDev(req, res, url)) return true;
  if (handleDefaultAgent(req, res, url.pathname) || handleBudgets(req, res, url)) return true;
  if (handleLifecycle(req, res, url, LIFECYCLE)) return true;
  if (handleAgentBootstrap(req, res, url.pathname) || handleAgentCreate(req, res, url.pathname)) {
    return true;
  }
  return handleRead(req, res, url);
};
