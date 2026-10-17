import type { IncomingMessage, ServerResponse } from 'node:http';
import { PutComputerSettings } from '@magnet/api-contract';
import type { ComputerSettings, ComputerSettingsSaved } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { checkOwnership, readComputerSettings } from './computer.js';
import type { ComputerDeps } from './computer.js';

/** Path of an agent's computer settings (GET, PUT); capture 1 is the agent id. */
export const COMPUTER_SETTINGS_PATH = /^\/v1\/agents\/([^/]+)\/computer\/settings$/;

/** Event appended with every settings change. */
export const SETTINGS_EVENT_TYPE = 'computer.settings_changed';
const EVENT_SOURCE = 'platform-api';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 1024;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/**
 * Whether a request is the computer settings route.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isComputerSettingsRoute(method: string | undefined, path: string): boolean {
  return (method === 'GET' || method === 'PUT') && COMPUTER_SETTINGS_PATH.test(path);
}

const SAVE_COLUMNS = 'isolated, shared_enabled, version';

/** Insert (expected 0) or update (expected = stored version) the row; undefined when stale. */
async function writeRow(
  c: pg.PoolClient,
  ids: { userId: string; agentId: string },
  body: PutComputerSettings,
): Promise<ComputerSettings | undefined> {
  const { userId, agentId } = ids;
  const values = [userId, agentId, body.isolated, body.shared_enabled];
  const r =
    body.expected_version === 0
      ? await c.query<ComputerSettings>(
          `INSERT INTO computer.agent_settings (user_id, agent_id, isolated, shared_enabled)
           VALUES ($1, $2, $3, $4) ON CONFLICT (user_id, agent_id) DO NOTHING
           RETURNING ${SAVE_COLUMNS}`,
          values,
        )
      : await c.query<ComputerSettings>(
          `UPDATE computer.agent_settings
           SET isolated = $3, shared_enabled = $4, version = version + 1, updated_at = now()
           WHERE user_id = $1 AND agent_id = $2 AND version = $5::int
           RETURNING ${SAVE_COLUMNS}`,
          [...values, body.expected_version],
        );
  return r.rows[0];
}

async function appendEvent(
  c: pg.PoolClient,
  ids: { userId: string; agentId: string },
  saved: ComputerSettings,
  now: Date,
): Promise<void> {
  const payload = {
    agent_id: ids.agentId,
    isolated: saved.isolated,
    shared_enabled: saved.shared_enabled,
    version: saved.version,
  };
  await c.query(
    `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id,
       source, trust)
     VALUES ($1, $2, NULL, $3, $4::jsonb, $5, $6, $7, 'user')`,
    [
      ...[ulid(), ids.agentId, SETTINGS_EVENT_TYPE, JSON.stringify(payload)],
      ...[now, ids.userId, EVENT_SOURCE],
    ],
  );
}

/** Save the settings and audit the change in one transaction; undefined when the version is stale. */
async function save(
  pool: pg.Pool,
  ids: { userId: string; agentId: string },
  body: PutComputerSettings,
  now: Date,
): Promise<ComputerSettings | undefined> {
  return withUserContext(pool, ids.userId, async (c) => {
    const saved = await writeRow(c, ids, body);
    if (saved !== undefined) await appendEvent(c, ids, saved, now);
    return saved;
  });
}

async function readBody(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (!(err instanceof BodyTooLargeError)) return undefined;
    sendError(res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
    return null;
  }
}

/** The validated PUT body, or undefined after answering 400 / 413. */
async function parsePut(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<PutComputerSettings | undefined> {
  const raw = await readBody(req, res);
  if (raw === null) return undefined;
  const parsed = PutComputerSettings.safeParse(raw);
  if (parsed.success) return parsed.data;
  const message = 'isolated, shared_enabled and expected_version required';
  sendError(res, HTTP_BAD_REQUEST, 'invalid_request', message);
  return undefined;
}

async function put(
  pool: pg.Pool,
  deps: ComputerDeps,
  ids: { userId: string; agentId: string },
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const input = await parsePut(req, res);
  if (input === undefined) return;
  const now = new Date((deps.now ?? Date.now)());
  const saved = await save(pool, ids, input, now);
  if (saved === undefined) {
    const settings = await readComputerSettings(pool, ids.userId, ids.agentId);
    return sendError(res, HTTP_CONFLICT, 'version_conflict', 'the settings changed; reload them', {
      settings,
    });
  }
  const body: ComputerSettingsSaved = { ...saved, applies_on_next_wake: true };
  sendJson(res, HTTP_OK, body);
}

async function ownsAgent(
  deps: ComputerDeps,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<boolean> {
  const owned = await checkOwnership(deps.agents, userId, agentId);
  if (owned === 'owned') return true;
  if (owned === 'not_found') sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
  else sendError(res, HTTP_BAD_GATEWAY, 'registry_unavailable', 'registry unavailable');
  return false;
}

/**
 * Handle `GET` and `PUT /v1/agents/:id/computer/settings`: whether the agent works in the user's
 * shared VM (the default) or in an isolated VM of its own, and whether an isolated VM gets the
 * shared folder. A change applies the next time the computer wakes; a stale `expected_version`
 * is refused with 409 `version_conflict`. Anyone but the agent's owner gets the same 404 as for
 * a missing agent.
 * @param deps - registry client and database pool.
 * @param userId - authenticated caller.
 * @param path - request path.
 * @param req - request (a PUT carries the JSON body).
 * @param res - response.
 */
export async function handleComputerSettings(
  deps: ComputerDeps,
  userId: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const agentId = COMPUTER_SETTINGS_PATH.exec(path)?.[1] ?? '';
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  const { pool } = deps;
  if (pool === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'settings_unavailable', 'settings not configured');
  }
  if (!(await ownsAgent(deps, userId, agentId, res))) return;
  try {
    if (req.method === 'PUT') return await put(pool, deps, { userId, agentId }, req, res);
    sendJson(res, HTTP_OK, await readComputerSettings(pool, userId, agentId));
  } catch {
    sendError(res, HTTP_BAD_GATEWAY, 'settings_unavailable', 'settings unavailable');
  }
}
