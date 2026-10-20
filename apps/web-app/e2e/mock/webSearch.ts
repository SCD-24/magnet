import { WEB_SEARCH_CONNECTION } from '@magnet/api-contract';
import type {
  PutWebSearchApiKeyResponse,
  WebSearchErrorCode,
  WebSearchListingField,
  WebSearchStatus,
} from '@magnet/api-contract';
import { STATUS_BAD_REQUEST, STATUS_NO_CONTENT, STATUS_OK, readBody, sendJson } from './http.js';
import type { Handler } from './http.js';
import { getAgents } from './model.js';

const CONTROL = '/__mock/web-search';
const PROVIDERS = '/v1/model-providers';
const KEY_PATH = '/v1/model-providers/web-search/api-key';
const CONNECTION_PATH = '/v1/model-providers/web-search';
const TOOLS_PATH = /^\/v1\/agents\/([^/:]+)\/tools$/;
const KEY_HINT_LENGTH = 4;
const BAD_KEY = 'bad-key';

interface State {
  /** The deployment has a search provider. */
  available: boolean;
  /** The listing carries no `webSearch` field at all, as an older server's does. */
  legacy: boolean;
  /** The user stored a key; the last characters of it are the hint. */
  hint: string | null;
  /** When the stored key was saved (ISO). */
  connectedAt: string;
  /** GET /v1/agents/:id/tools lists web_search for the agents the mock serves. */
  toolEnabled: boolean;
  /** Every PUT api-key body received, for assertions. */
  saved: string[];
  removals: number;
}

const initial = (): State => ({
  available: false,
  legacy: true,
  hint: null,
  connectedAt: new Date(0).toISOString(),
  toolEnabled: false,
  saved: [],
  removals: 0,
});

let state = initial();

/** Restores the default: no search provider, no key, no tool. */
export function resetWebSearch(): void {
  state = initial();
}

function webSearchStatus(): WebSearchStatus {
  return { available: state.available, connected: state.hint !== null, keyHint: state.hint };
}

function listing(): { providers: never[] } & WebSearchListingField {
  const base = { providers: [] };
  return state.legacy ? base : { ...base, webSearch: webSearchStatus() };
}

function tools(): unknown {
  return {
    version: 1,
    tools: state.toolEnabled
      ? [
          {
            tool_id: 'web_search',
            version: 1,
            actions: ['search'],
            name: 'Web search',
            description: 'Search the web.',
            available: true,
          },
        ]
      : [],
  };
}

async function putKey(req: Parameters<Handler>[0], res: Parameters<Handler>[1]): Promise<void> {
  const body = JSON.parse((await readBody(req)) || '{}') as { apiKey?: unknown };
  const key = typeof body.apiKey === 'string' ? body.apiKey : '';
  if (key === '' || key === BAD_KEY) {
    const code: WebSearchErrorCode = 'invalid_api_key';
    sendJson(res, STATUS_BAD_REQUEST, { code, message: code.replace(/_/g, ' ') });
    return;
  }
  state.saved.push(key);
  state.hint = key.slice(-KEY_HINT_LENGTH);
  state.connectedAt = new Date().toISOString();
  const row: PutWebSearchApiKeyResponse = {
    provider: WEB_SEARCH_CONNECTION,
    connected: true,
    authKind: 'api_key',
    keyHint: state.hint,
    status: 'active',
    connectedAt: state.connectedAt,
    subscriptionAvailable: false,
  };
  sendJson(res, STATUS_OK, row);
}

/**
 * Serves the web search key routes: the model provider listing (with the `webSearch` state when
 * the control made search available), PUT/DELETE of the key, and the agent tool list.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to web search.
 */
export const handleWebSearch: Handler = (req, res, url) => {
  const { pathname } = url;
  if (req.method === 'GET' && pathname === PROVIDERS) {
    sendJson(res, STATUS_OK, listing());
    return true;
  }
  if (req.method === 'GET' && TOOLS_PATH.test(pathname) && state.toolEnabled) {
    const id = decodeURIComponent((TOOLS_PATH.exec(pathname) as RegExpExecArray)[1] as string);
    const known = (getAgents() as { id: string }[]).some((agent) => agent.id === id);
    if (!known) return false;
    sendJson(res, STATUS_OK, tools());
    return true;
  }
  if (req.method === 'PUT' && pathname === KEY_PATH) {
    void putKey(req, res);
    return true;
  }
  if (req.method === 'DELETE' && pathname === CONNECTION_PATH) {
    state.hint = null;
    state.removals += 1;
    res.writeHead(STATUS_NO_CONTENT).end();
    return true;
  }
  return false;
};

async function configure(req: Parameters<Handler>[0], res: Parameters<Handler>[1]): Promise<void> {
  const body = JSON.parse((await readBody(req)) || '{}') as Partial<
    Pick<State, 'available' | 'toolEnabled'> & { connected: boolean; legacy: boolean }
  >;
  if (body.available !== undefined) {
    state.available = body.available;
    state.legacy = false;
  }
  if (body.legacy !== undefined) state.legacy = body.legacy;
  if (body.toolEnabled !== undefined) state.toolEnabled = body.toolEnabled;
  if (body.connected !== undefined) state.hint = body.connected ? 'k123' : null;
  res.writeHead(STATUS_NO_CONTENT).end();
}

/**
 * Test-only routes: POST /__mock/web-search with { available?, connected?, toolEnabled?, legacy? }
 * sets the web search state (nothing is available by default, so the Settings row is hidden);
 * GET /__mock/web-search returns { saved, removals, connected }. POST /__mock/reset restores the
 * defaults.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the control.
 */
export const handleWebSearchControl: Handler = (req, res, url) => {
  if (url.pathname !== CONTROL) return false;
  if (req.method === 'GET') {
    sendJson(res, STATUS_OK, {
      saved: state.saved,
      removals: state.removals,
      connected: state.hint !== null,
    });
    return true;
  }
  if (req.method !== 'POST') return false;
  void configure(req, res);
  return true;
};
