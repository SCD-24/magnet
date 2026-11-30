import {
  PutSystemGuidance,
  SYSTEM_GUIDANCE_SECTIONS,
  type SystemGuidanceDefinition,
} from '@magnet/api-contract/system-guidance';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  STATUS_BAD_REQUEST,
  STATUS_NOT_FOUND,
  STATUS_NO_CONTENT,
  STATUS_OK,
  STATUS_UNAUTHORIZED,
  readBody,
  sendJson,
  type Handler,
} from './http.js';
import { ACCESS_TOKEN } from './oidc.js';

const GUIDANCE_PATH = '/v1/me/system-guidance';
const GUIDANCE_KEY = /^\/v1\/me\/system-guidance\/([^/]+)$/;
const AGENT_BRAIN_MODE = /^\/v1\/agents\/([^/]+)\/brain\/mode$/;
const ADMIN_USERS_PATH = '/v1/admin/users';
const BRAIN_MODE = 'shadow';
const NO_LESSONS = 0;

/** A signed-up account waiting for approval, in the shape of the admin API (`PendingUser`). */
const PENDING_USER = {
  id: 'e2e-pending-user-id',
  username: 'e2e-pending',
  email: 'pending@example.test',
  emailVerified: true,
  signedUpAt: '2026-01-02T03:04:05.000Z',
  status: 'pending',
};

/** Three pending sign-ups, so the row spacing of the People list can be checked. */
const PENDING_USERS = [
  PENDING_USER,
  {
    ...PENDING_USER,
    id: 'e2e-pending-2',
    username: 'e2e-pending-2',
    email: 'pending2@example.test',
    signedUpAt: '2026-01-03T09:15:00.000Z',
  },
  {
    ...PENDING_USER,
    id: 'e2e-pending-3',
    username: 'e2e-pending-3',
    email: 'pending3@example.test',
    emailVerified: false,
    signedUpAt: '2026-01-04T17:40:00.000Z',
  },
];

/** The shared computer of a user who has none yet (`SharedComputerStatus` with `exists: false`). */
const NO_SHARED_COMPUTER = {
  exists: false,
  vm_id: '',
  state: '',
  version: 0,
  agents: [],
  programs_running: true,
  root_agents: [],
};

/** Lesson counts of a brain that has learned nothing (`BrainStats`). */
const EMPTY_BRAIN_STATS = {
  lessons_by_state: {
    candidate: NO_LESSONS,
    active: NO_LESSONS,
    strong: NO_LESSONS,
    archived: NO_LESSONS,
    deleted: NO_LESSONS,
  },
  shadow_would_have_served: NO_LESSONS,
  recoveries_scored: NO_LESSONS,
  matched_own_recovery: NO_LESSONS,
};

const BRAIN_THRESHOLDS = [
  {
    name: 'activationTasks',
    value: 3,
    floor: 2,
    ceiling: 8,
    locked: false,
    default_value: 3,
    reason: 'default',
    updated_at: null,
  },
  {
    name: 'strongRuns',
    value: 5,
    floor: 4,
    ceiling: 12,
    locked: true,
    default_value: 5,
    reason: 'locked by you',
    updated_at: '2026-11-01T10:00:00Z',
  },
];

/** Fixed GET answers by path; each body passes the parser of the page's own *Api.ts. */
const STATIC_READS: Record<string, unknown> = {
  '/v1/admin/feedback': { reports: [], nextBefore: null },
  '/v1/computer': NO_SHARED_COMPUTER,
  '/v1/connections': [],
  '/v1/connectors': [],
  '/v1/connectors/listed': [],
  '/v1/me/brain/lessons': { groups: [], lessons: [] },
  '/v1/me/brain/stats': EMPTY_BRAIN_STATS,
  '/v1/me/brain/mode': { agent_id: null, mode: BRAIN_MODE },
  '/v1/me/brain/thresholds': { thresholds: BRAIN_THRESHOLDS },
  '/v1/me/brain/thresholds/changes': { changes: [] },
};

function sectionOf(def: SystemGuidanceDefinition, text: string, customized: boolean) {
  const { key, title, description, defaultText } = def;
  return { key, title, description, text, defaultText, customized };
}

function guidanceList() {
  return {
    sections: SYSTEM_GUIDANCE_SECTIONS.map((def) => sectionOf(def, def.defaultText, false)),
  };
}

async function saveGuidance(req: IncomingMessage, res: ServerResponse, key: string) {
  const def = SYSTEM_GUIDANCE_SECTIONS.find((section) => section.key === key);
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    body = undefined;
  }
  const parsed = PutSystemGuidance.safeParse(body);
  if (!def) return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  if (!parsed.success) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_argument' });
  sendJson(res, STATUS_OK, sectionOf(def, parsed.data.text, true));
}

/** PUT and DELETE of one guidance section; the mock keeps no text, so a reset has nothing to do. */
function handleGuidanceWrite(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  const key = GUIDANCE_KEY.exec(pathname)?.[1];
  if (key === undefined || (req.method !== 'PUT' && req.method !== 'DELETE')) return false;
  if (req.method === 'PUT') void saveGuidance(req, res, decodeURIComponent(key));
  else res.writeHead(STATUS_NO_CONTENT).end();
  return true;
}

/** The body a GET answers, or undefined when the path is not one of these pages'. */
function readBodyFor(url: URL): unknown {
  const { pathname } = url;
  if (pathname === GUIDANCE_PATH) return guidanceList();
  if (pathname === ADMIN_USERS_PATH) {
    const pending = url.searchParams.get('status') === 'pending';
    return { users: pending ? PENDING_USERS : [] };
  }
  const agentId = AGENT_BRAIN_MODE.exec(pathname)?.[1];
  if (agentId !== undefined) return { agent_id: decodeURIComponent(agentId), mode: BRAIN_MODE };
  return STATIC_READS[pathname];
}

/**
 * Serves the settings pages the other mock modules leave out: system guidance, People (admin
 * users), Lessons (brain), Connections and the shared computer. Reads answer empty or default
 * payloads that pass the web app's own parsers; guidance saves echo the saved section.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to these pages.
 */
export const handleSettingsPages: Handler = (req, res, url) => {
  const mine = handleGuidanceWrite(req, res, url.pathname);
  if (mine) return true;
  const body = req.method === 'GET' ? readBodyFor(url) : undefined;
  if (body === undefined) return false;
  if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}`) {
    sendJson(res, STATUS_UNAUTHORIZED, { code: 'unauthorized' });
  } else sendJson(res, STATUS_OK, body);
  return true;
};
