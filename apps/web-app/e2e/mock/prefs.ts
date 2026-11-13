import { SetAgentNotificationsRequest } from '@magnet/api-contract';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { STATUS_BAD_REQUEST, STATUS_CONFLICT, STATUS_OK, readBody, sendJson } from './http.js';
import { sendAfterDelay } from './audit.js';
import { AGENT_B_ID } from './ids.js';

/** Legacy route the web app calls today (camelCase, unversioned). */
const PREFS_PATH = /^\/v1\/agents\/([^/]+)\/notification-prefs$/;
/** Versioned route of the platform API contract (snake_case, version / expected_version). */
const NOTIFICATIONS_PATH = /^\/v1\/agents\/([^/]+)\/notifications$/;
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

/** Prefs plus the version both routes share: 0 until the first save, then +1 per save. */
interface Stored extends Prefs {
  version: number;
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

let saved = new Map<string, Stored>();

/** Forgets every saved value, restoring the per-agent defaults. */
export function resetPrefs(): void {
  saved = new Map();
}

function current(agentId: string): Stored {
  return saved.get(agentId) ?? { ...(agentId === AGENT_B_ID ? SECOND : FIRST), version: 0 };
}

function plain(stored: Stored): Prefs {
  return {
    quietStartMin: stored.quietStartMin,
    quietEndMin: stored.quietEndMin,
    timezone: stored.timezone,
    batchWindowSecs: stored.batchWindowSecs,
  };
}

function wire(agentId: string, stored: Stored) {
  return {
    agent_id: agentId,
    quiet_start_min: stored.quietStartMin,
    quiet_end_min: stored.quietEndMin,
    timezone: stored.timezone,
    batch_window_secs: stored.batchWindowSecs,
    version: stored.version,
  };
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

async function putLegacy(req: IncomingMessage, res: ServerResponse, agentId: string) {
  const prefs = parsePrefs(await readBody(req));
  if (!prefs) {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
    return;
  }
  const next: Stored = { ...prefs, version: current(agentId).version + 1 };
  saved.set(agentId, next);
  sendAfterDelay(res, agentId, STATUS_OK, plain(next));
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

async function putVersioned(req: IncomingMessage, res: ServerResponse, agentId: string) {
  const parsed = SetAgentNotificationsRequest.safeParse(parseJson(await readBody(req)));
  if (!parsed.success) {
    const fields = z.flattenError(parsed.error).fieldErrors;
    sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_argument', message: 'invalid', fields });
    return;
  }
  const now = current(agentId);
  if (parsed.data.expected_version !== now.version) {
    const stale = { code: 'version_conflict', message: 'version_conflict' };
    sendAfterDelay(res, agentId, STATUS_CONFLICT, { ...stale, notifications: wire(agentId, now) });
    return;
  }
  const { data } = parsed;
  const next: Stored = {
    quietStartMin: data.quiet_start_min,
    quietEndMin: data.quiet_end_min,
    timezone: data.timezone,
    batchWindowSecs: data.batch_window_secs,
    version: now.version + 1,
  };
  saved.set(agentId, next);
  sendAfterDelay(res, agentId, STATUS_OK, wire(agentId, next));
}

/**
 * Serves GET/PUT /v1/agents/:id/notification-prefs (legacy) and GET/PUT /v1/agents/:id/notifications
 * (versioned, 409 with the current settings when expected_version is stale), with per-agent state.
 * @param req - the request.
 * @param res - the response.
 * @param pathname - request path.
 * @returns true when the route belongs to the notification prefs.
 */
export function handlePrefs(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  const legacy = PREFS_PATH.exec(pathname);
  const hit = legacy ?? NOTIFICATIONS_PATH.exec(pathname);
  if (!hit || (req.method !== 'GET' && req.method !== 'PUT')) return false;
  const agentId = decodeURIComponent(hit[1] as string);
  if (req.method === 'PUT') void (legacy ? putLegacy : putVersioned)(req, res, agentId);
  else sendJson(res, STATUS_OK, legacy ? plain(current(agentId)) : wire(agentId, current(agentId)));
  return true;
}
