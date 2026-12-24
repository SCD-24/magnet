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
const AUTH_MODE_PATH = /^\/v1\/model-providers\/([^/]+)\/auth-mode$/;
const TOOLS_PATH = /^\/v1\/agents\/([^/:]+)\/tools$/;
const KEY_HINT_LENGTH = 4;
const BAD_KEY = 'bad-key';

interface State {
  available: boolean;
  legacy: boolean;
  providers: unknown[];
  hint: string | null;
  connectedAt: string;
  toolEnabled: boolean;
  routinesTool: boolean;
  skillsActions: string[];
  toolsVersion: number;
  saved: string[];
  removals: number;
}

const initial = (): State => ({
  available: false,
  legacy: true,
  providers: [],
  hint: null,
  connectedAt: new Date(0).toISOString(),
  toolEnabled: false,
  routinesTool: false,
  skillsActions: ['read'],
  toolsVersion: 1,
  saved: [],
  removals: 0,
});

let state = initial();

export function resetWebSearch(): void {
  state = initial();
}

function webSearchStatus(): WebSearchStatus {
  return { available: state.available, connected: state.hint !== null, keyHint: state.hint };
}

function listing(): { providers: unknown[] } & WebSearchListingField {
  const base = { providers: state.providers };
  return state.legacy ? base : { ...base, webSearch: webSearchStatus() };
}

const WEB_SEARCH_TOOL = {
  tool_id: 'web_search',
  version: 1,
  actions: ['search'],
  name: 'Web search',
  description: 'Search the web.',
  available: true,
};
const SKILLS_TOOL = {
  tool_id: 'skills',
  version: 1,
  name: 'Skills',
  description: 'Read and propose skills.',
  available: true,
};
const ROUTINES_TOOL = {
  tool_id: 'routines',
  version: 1,
  actions: ['list', 'create', 'update', 'pause', 'resume', 'delete'],
  name: 'Routines',
  description: 'Manage recurring routines.',
  available: true,
};

function tools(): unknown {
  const list = [
    ...(state.skillsActions.length > 0 ? [{ ...SKILLS_TOOL, actions: state.skillsActions }] : []),
    ...(state.toolEnabled ? [WEB_SEARCH_TOOL] : []),
    ...(state.routinesTool ? [ROUTINES_TOOL] : []),
  ];
  return { version: state.toolsVersion, tools: list };
}

function toolsAgent(path: string): { id: string; handle: string; status: string } | undefined {
  const id = decodeURIComponent((TOOLS_PATH.exec(path) as RegExpExecArray)[1] as string);
  return (getAgents() as { id: string; handle: string; status: string }[]).find(
    (agent) => agent.id === id,
  );
}

async function putTools(
  req: Parameters<Handler>[0],
  res: Parameters<Handler>[1],
  agent: { id: string; handle: string; status: string },
): Promise<void> {
  const body = JSON.parse((await readBody(req)) || '{}') as {
    tools?: { tool_id?: string; actions?: string[] }[];
  };
  const next = (body.tools ?? []).some((grant) => grant.tool_id === 'routines');
  const skills = (body.tools ?? []).find((grant) => grant.tool_id === 'skills')?.actions ?? [];
  const changed = next !== state.routinesTool || skills.join() !== state.skillsActions.join();
  state.routinesTool = next;
  state.skillsActions = skills;
  if (changed) state.toolsVersion += 1;
  sendJson(res, STATUS_OK, {
    agent: { ...agent, version: state.toolsVersion },
    changed,
    version: state.toolsVersion,
  });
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

async function putAuthMode(
  req: Parameters<Handler>[0],
  res: Parameters<Handler>[1],
  provider: string,
): Promise<void> {
  const body = JSON.parse((await readBody(req)) || '{}') as { authMode?: string };
  sendJson(res, STATUS_OK, {
    provider,
    connected: true,
    authKind: body.authMode,
    keyHint: null,
    status: 'active',
    connectedAt: new Date(0).toISOString(),
    subscriptionAvailable: true,
    hasApiKey: true,
    hasSubscription: true,
    authMode: body.authMode,
  });
}

export const handleAuthMode: Handler = (req, res, url) => {
  const match = req.method === 'PUT' ? AUTH_MODE_PATH.exec(url.pathname) : null;
  if (match) void putAuthMode(req, res, decodeURIComponent(match[1] as string));
  return Boolean(match);
};

export const handleWebSearch: Handler = (req, res, url) => {
  const { pathname } = url;
  if (req.method === 'GET' && pathname === PROVIDERS) {
    sendJson(res, STATUS_OK, listing());
    return true;
  }
  if (TOOLS_PATH.test(pathname) && (req.method === 'GET' || req.method === 'PUT')) {
    const agent = toolsAgent(pathname);
    if (!agent) return false;
    if (req.method === 'PUT') void putTools(req, res, agent);
    else sendJson(res, STATUS_OK, tools());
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
    Pick<State, 'available' | 'toolEnabled' | 'routinesTool' | 'providers'> & {
      connected: boolean;
      legacy: boolean;
    }
  >;
  if (body.available !== undefined) {
    state.available = body.available;
    state.legacy = false;
  }
  if (body.legacy !== undefined) state.legacy = body.legacy;
  if (body.providers !== undefined) state.providers = body.providers;
  if (body.toolEnabled !== undefined) state.toolEnabled = body.toolEnabled;
  if (body.routinesTool !== undefined) state.routinesTool = body.routinesTool;
  if (body.connected !== undefined) state.hint = body.connected ? 'k123' : null;
  res.writeHead(STATUS_NO_CONTENT).end();
}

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
