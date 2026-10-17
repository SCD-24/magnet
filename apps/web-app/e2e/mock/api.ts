import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  STATUS_NOT_FOUND,
  STATUS_OK,
  STATUS_UNAUTHORIZED,
  sendJson,
  type Handler,
} from './http.js';
import { recordWrite } from './audit.js';
import { handleCreateAgent } from './created.js';
import { THREAD_EVENTS, consumeFault } from './faults.js';
import { getAgent, getAgents, getCatalog, handlePutModel, hasAgents } from './model.js';
import { ACCESS_TOKEN } from './oidc.js';
import { handlePrefs } from './prefs.js';
import { handleSharedFiles } from './sharedFiles.js';
import { MESSAGE_EVENT_ID, getApprovals, getThreadEvents } from './thread.js';

const AGENT_MODEL = /^\/v1\/agents\/([^/]+)\/model$/;

function routes(pathname: string): unknown {
  const agent = getAgent();
  if (pathname === '/v1/me') {
    return {
      userId: 'e2e-user-id',
      username: 'e2e-user',
      defaultAgentId: hasAgents() ? agent.id : null,
      modelProvidersReady: true,
    };
  }
  if (pathname === '/v1/agents') {
    return { agents: getAgents(), nextPageToken: null };
  }
  if (pathname === '/v1/models') return getCatalog();
  if (pathname === '/v1/approvals') return { approvals: getApprovals(agent.id), nextAfter: null };
  if (pathname === '/v1/model-providers') return { providers: [] };
  if (pathname === '/v1/channel-identities') return { identities: [], nextPageToken: null };
  const thread = THREAD_EVENTS.exec(pathname);
  if (thread) {
    return { events: getThreadEvents(decodeURIComponent(thread[1] as string)), nextAfter: null };
  }
  return undefined;
}

function respond(res: ServerResponse, url: URL): void {
  const body = routes(url.pathname);
  if (body === undefined) sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  else sendJson(res, STATUS_OK, body);
}

function handleMessages(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  if (req.method !== 'POST' || pathname !== '/v1/messages') return false;
  sendJson(res, STATUS_OK, { eventId: MESSAGE_EVENT_ID });
  return true;
}

function handleAgentCreate(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  if (req.method !== 'POST' || pathname !== '/v1/agents') return false;
  const handles = (getAgents() as { handle: string }[]).map((a) => a.handle);
  void handleCreateAgent(req, res, handles);
  return true;
}

/**
 * Serves the platform API fixtures; every route requires the stub bearer token.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the API.
 */
export const handleApi: Handler = (req, res, url) => {
  if (!url.pathname.startsWith('/v1/')) return false;
  if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}`) {
    sendJson(res, STATUS_UNAUTHORIZED, { code: 'unauthorized' });
    return true;
  }
  recordWrite(req.method, url.pathname);
  if (handlePrefs(req, res, url.pathname) || handleSharedFiles(req, res, url)) return true;
  if (handleMessages(req, res, url.pathname)) return true;
  const target = req.method === 'PUT' ? AGENT_MODEL.exec(url.pathname) : null;
  if (target) {
    void handlePutModel(req, res, decodeURIComponent(target[1] as string));
    return true;
  }
  if (handleAgentCreate(req, res, url.pathname)) return true;
  if (req.method !== 'GET') {
    sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
    return true;
  }
  const fault = consumeFault(url.pathname);
  if (fault && 'status' in fault) sendJson(res, fault.status, fault.body);
  else if (fault) setTimeout(() => respond(res, url), fault.delayMs);
  else respond(res, url);
  return true;
};
