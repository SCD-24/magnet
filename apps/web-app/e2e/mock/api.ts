import { loadModelSelectionFixture } from '@magnet/api-contract/fixtures';
import {
  STATUS_NOT_FOUND,
  STATUS_OK,
  STATUS_UNAUTHORIZED,
  sendJson,
  type Handler,
} from './http.js';
import { getAgent, handlePutModel } from './model.js';
import { ACCESS_TOKEN } from './oidc.js';

const THREAD_EVENTS = /^\/v1\/threads\/[^/]+\/events$/;
const AGENT_MODEL = /^\/v1\/agents\/([^/]+)\/model$/;

function routes(pathname: string): unknown {
  const agent = getAgent();
  if (pathname === '/v1/me') {
    return {
      userId: 'e2e-user-id',
      username: 'e2e-user',
      defaultAgentId: agent.id,
      modelProvidersReady: true,
    };
  }
  if (pathname === '/v1/agents') return { agents: [agent], nextPageToken: null };
  if (pathname === '/v1/models') return loadModelSelectionFixture('list-models.ok.json');
  if (pathname === '/v1/approvals') return { approvals: [], nextAfter: null };
  if (pathname === '/v1/model-providers') return { providers: [] };
  if (pathname === '/v1/channel-identities') return { identities: [], nextPageToken: null };
  if (THREAD_EVENTS.test(pathname)) return { events: [], nextAfter: null };
  return undefined;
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
  const target = req.method === 'PUT' ? AGENT_MODEL.exec(url.pathname) : null;
  if (target) {
    if (target[1] === getAgent().id) void handlePutModel(req, res);
    else sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
    return true;
  }
  const body = req.method === 'GET' ? routes(url.pathname) : undefined;
  if (body === undefined) sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  else sendJson(res, STATUS_OK, body);
  return true;
};
