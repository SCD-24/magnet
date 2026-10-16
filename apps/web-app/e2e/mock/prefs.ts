import type { IncomingMessage, ServerResponse } from 'node:http';
import { STATUS_BAD_REQUEST, STATUS_OK, readBody, sendJson } from './http.js';

/** Id of the optional second mock agent (enabled via POST /__mock/seed { agents: 2 }). */
export const SECOND_AGENT_ID = 'agent-2';

const PREFS_PATH = /^\/v1\/agents\/([^/]+)\/notification-prefs$/;
const FIRST_BATCH_SECS = 900;
const SECOND_BATCH_SECS = 3600;
const PARIS_QUIET_START = 1320;
const PARIS_QUIET_END = 420;
const TOKYO_QUIET_START = 60;
const TOKYO_QUIET_END = 120;

interface Prefs {
  quietStartMin: number | null;
  quietEndMin: number | null;
  timezone: string;
  batchWindowSecs: number;
}

const FIRST: Prefs = {
  quietStartMin: PARIS_QUIET_START,
  quietEndMin: PARIS_QUIET_END,
  timezone: 'Europe/Paris',
  batchWindowSecs: FIRST_BATCH_SECS,
};
const SECOND: Prefs = {
  quietStartMin: TOKYO_QUIET_START,
  quietEndMin: TOKYO_QUIET_END,
  timezone: 'Asia/Tokyo',
  batchWindowSecs: SECOND_BATCH_SECS,
};

let saved = new Map<string, Prefs>();

/** Forgets every saved value, restoring the per-agent defaults. */
export function resetPrefs(): void {
  saved = new Map();
}

function current(agentId: string): Prefs {
  return saved.get(agentId) ?? (agentId === SECOND_AGENT_ID ? SECOND : FIRST);
}

function parsePrefs(raw: string): Prefs | undefined {
  try {
    const body = JSON.parse(raw) as Partial<Prefs>;
    const ok =
      typeof body.timezone === 'string' &&
      typeof body.batchWindowSecs === 'number' &&
      body.quietStartMin !== undefined &&
      body.quietEndMin !== undefined;
    return ok ? (body as Prefs) : undefined;
  } catch {
    return undefined;
  }
}

async function put(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void> {
  const prefs = parsePrefs(await readBody(req));
  if (!prefs) {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
    return;
  }
  saved.set(agentId, prefs);
  sendJson(res, STATUS_OK, prefs);
}

/**
 * Serves GET/PUT /v1/agents/:id/notification-prefs with per-agent state.
 * @param req - the request.
 * @param res - the response.
 * @param pathname - request path.
 * @returns true when the route belongs to the notification prefs.
 */
export function handlePrefs(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  const hit = PREFS_PATH.exec(pathname);
  if (!hit || (req.method !== 'GET' && req.method !== 'PUT')) return false;
  const agentId = decodeURIComponent(hit[1] as string);
  if (req.method === 'PUT') void put(req, res, agentId);
  else sendJson(res, STATUS_OK, current(agentId));
  return true;
}
