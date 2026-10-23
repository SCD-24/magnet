import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { PutComputerSettings } from '@magnet/api-contract';
import type { ComputerSettings, ComputerSettingsSaved } from '@magnet/api-contract';
import type { Computer } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import { answerOwnership, checkOwnership } from './computer.js';
import type { ComputerDeps } from './computer.js';
import { COMPUTER_RPC_TIMEOUT_MS } from './computer-wake.js';

const RPC = { timeoutMs: COMPUTER_RPC_TIMEOUT_MS };

/** Path of an agent's computer settings (GET, PUT); capture 1 is the agent id. */
export const COMPUTER_SETTINGS_PATH = /^\/v1\/agents\/([^/]+)\/computer\/settings$/;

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

type Ids = { userId: string; agentId: string };

/** The settings as the REST contract has them (the runtime owns the store). */
function toSettings(s: {
  isolated: boolean;
  sharedEnabled: boolean;
  version: number;
}): ComputerSettings {
  return { isolated: s.isolated, shared_enabled: s.sharedEnabled, version: s.version };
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

/** Save through the runtime; a stale version answers 409 with the settings now stored. */
async function save(
  computer: Client<typeof Computer>,
  ids: Ids,
  input: PutComputerSettings,
  res: ServerResponse,
): Promise<void> {
  try {
    const saved = await computer.updateComputerSettings(
      {
        ...ids,
        isolated: input.isolated,
        sharedEnabled: input.shared_enabled,
        expectedVersion: input.expected_version,
      },
      RPC,
    );
    const body: ComputerSettingsSaved = { ...toSettings(saved), applies_on_next_wake: true };
    sendJson(res, HTTP_OK, body);
  } catch (err) {
    if (!(err instanceof ConnectError && err.code === Code.Aborted)) throw err;
    const settings = toSettings(await computer.getComputerSettings(ids, RPC));
    const message = 'the settings changed; reload them';
    sendError(res, HTTP_CONFLICT, 'version_conflict', message, { settings });
  }
}

async function put(
  computer: Client<typeof Computer>,
  ids: Ids,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const input = await parsePut(req, res);
  if (input !== undefined) await save(computer, ids, input, res);
}

async function readSettings(
  computer: Client<typeof Computer>,
  ids: { userId: string; agentId: string },
): Promise<ComputerSettings> {
  return toSettings(await computer.getComputerSettings(ids, RPC));
}

/** Answer a runtime failure: the owner was checked first, so a refusal means the agent is gone. */
function failSettings(err: unknown, res: ServerResponse): void {
  const code = err instanceof ConnectError ? err.code : undefined;
  if (code === Code.PermissionDenied || code === Code.NotFound) {
    return sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
  }
  sendError(res, HTTP_BAD_GATEWAY, 'settings_unavailable', 'settings unavailable');
}

/**
 * Handle `GET` and `PUT /v1/agents/:id/computer/settings` by proxying to the Computer Runtime,
 * which owns the settings: whether the agent works in the user's shared VM (the default) or in an
 * isolated VM of its own, and whether an isolated VM gets the shared folder. A change applies the
 * next time the computer wakes; a stale `expected_version` is refused with 409 `version_conflict`.
 * Anyone but the agent's owner gets the same 404 as for a missing agent.
 * @param deps - registry and Computer Runtime clients.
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
  const { computer } = deps;
  if (computer === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'settings_unavailable', 'settings not configured');
  }
  if (!answerOwnership(await checkOwnership(deps.agents, userId, agentId), res)) return;
  try {
    if (req.method === 'PUT') return await put(computer, { userId, agentId }, req, res);
    sendJson(res, HTTP_OK, await readSettings(computer, { userId, agentId }));
  } catch (err) {
    failSettings(err, res);
  }
}
