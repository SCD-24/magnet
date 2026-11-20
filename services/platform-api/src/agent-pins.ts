import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  CreatePin,
  PIN_ERROR_CODES,
  PIN_MAX_CHARS_EACH,
  PIN_TITLE_MAX,
  PatchPin,
} from '@magnet/api-contract/retrieval';
import type { AgentPin, AgentPins, PinErrorCode } from '@magnet/api-contract/retrieval';
import type { Agents, KnowledgeAdmin, Pin, Pins } from '@magnet/guard-proto';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import type { z } from 'zod';
import { sendUpstreamError } from './upstream-errors.js';
import { parseBody as validate } from './validation.js';

/** Path of the collection endpoint (GET, POST); capture 1 is the agent id. */
export const AGENT_PINS_PATH = /^\/v1\/agents\/([^/]+)\/pins$/;
/** Path of one pin (PATCH, DELETE); capture 1 is the agent id, capture 2 the pin id. */
export const AGENT_PIN_PATH = /^\/v1\/agents\/([^/]+)\/pins\/([^/]+)$/;
/** Path of a pin's refresh (POST); capture 1 is the agent id, capture 2 the pin id. */
export const AGENT_PIN_REFRESH_PATH = /^\/v1\/agents\/([^/]+)\/pins\/([^/]+)\/refresh$/;

/** Dependencies of the agent pin endpoints. */
export interface AgentPinsDeps {
  agents: Client<typeof Agents>;
  /** memory-engine KnowledgeAdmin client; absent when MEMORY_ENGINE_URL is unset (routes answer 503). */
  knowledgeAdmin?: Client<typeof KnowledgeAdmin> | undefined;
  /** NATIVE_DEVELOPMENT: every pin route answers 404 unless it is true. */
  nativeDevelopment?: boolean | undefined;
}

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const HTTP_UNPROCESSABLE = 422;
const HTTP_UNAVAILABLE = 503;
/** Longest JSON encoding of one character: a six-byte `\uXXXX` escape. */
const UTF8_MAX_BYTES = 6;
/** Room for the JSON braces and the keys. */
const ENVELOPE_BYTES = 256;
/** Bytes of a JSON body holding the longest title and text. */
const MAX_BODY_BYTES = (PIN_MAX_CHARS_EACH + PIN_TITLE_MAX) * UTF8_MAX_BYTES + ENVELOPE_BYTES;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** memory-engine's FailedPrecondition message while retrieval is switched off. */
const RETRIEVAL_OFF = 'retrieval_off';

const PIN_STATUS: Record<PinErrorCode, number> = {
  pin_limit: HTTP_CONFLICT,
  pin_too_large: HTTP_TOO_LARGE,
  pin_source_missing: HTTP_NOT_FOUND,
  pin_unreadable: HTTP_UNPROCESSABLE,
  pin_not_found: HTTP_NOT_FOUND,
};

/**
 * Whether a request is one of the pin routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isAgentPinsRoute(method: string | undefined, path: string): boolean {
  if (AGENT_PINS_PATH.test(path)) return method === 'GET' || method === 'POST';
  if (AGENT_PIN_REFRESH_PATH.test(path)) return method === 'POST';
  return AGENT_PIN_PATH.test(path) && (method === 'PATCH' || method === 'DELETE');
}

/** The proto's empty source path means none; the contract says null. */
function toPin(p: Pin): AgentPin {
  return {
    id: p.id,
    title: p.title,
    sourcePath: p.sourcePath === '' ? null : p.sourcePath,
    chars: p.chars,
    trusted: p.trusted,
    changed: p.changed,
    pinnedAt: p.pinnedAt,
  };
}

function toPins(p: Pins): AgentPins {
  return { pins: p.pins.map(toPin), usedChars: p.usedChars, maxChars: p.maxChars };
}

const absent = (res: ServerResponse): void => {
  sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
};

const isPinCode = (message: string): message is PinErrorCode =>
  (PIN_ERROR_CODES as readonly string[]).includes(message);

/** Answer an upstream failure: a pin code, the feature absent, a refused argument, or 503 / 502. */
function fail(res: ServerResponse, err: unknown): void {
  if (!(err instanceof ConnectError)) return sendUpstreamError(res, err, 'pins_unavailable');
  if (isPinCode(err.rawMessage)) {
    return sendError(res, PIN_STATUS[err.rawMessage], err.rawMessage, err.rawMessage);
  }
  if (err.code === Code.Unimplemented) return absent(res);
  if (err.code === Code.FailedPrecondition && err.rawMessage.includes(RETRIEVAL_OFF)) {
    return absent(res);
  }
  if (err.code === Code.InvalidArgument) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_body', err.rawMessage);
  }
  sendUpstreamError(res, err, 'pins_unavailable');
}

/** The agent is the caller's own iff the registry returns it (others' agents are NotFound). */
async function isOwnAgent(
  agents: Client<typeof Agents>,
  userId: string,
  agentId: string,
): Promise<boolean> {
  try {
    await agents.getAgent({ userId, agentId });
    return true;
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) return false;
    throw err;
  }
}

/** One request to a pin route. */
interface Ctx {
  admin: Client<typeof KnowledgeAdmin>;
  userId: string;
  agentId: string;
  pinId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

/** Validate a body against a schema; answers 400 / 413 and returns undefined on failure. */
async function parseJson<T>(c: Ctx, schema: z.ZodType<T>): Promise<T | undefined> {
  const raw = await readJsonOr413(c.req, c.res, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  return validate(schema, raw, c.res);
}

async function create(c: Ctx): Promise<void> {
  const input = await parseJson(c, CreatePin);
  if (input === undefined) return;
  const source =
    'path' in input
      ? ({ case: 'path', value: input.path } as const)
      : ({ case: 'text', value: { title: input.title, text: input.text } } as const);
  const pin = await c.admin.createPin({ userId: c.userId, agentId: c.agentId, source });
  sendJson(c.res, HTTP_CREATED, toPin(pin));
}

async function patch(c: Ctx): Promise<void> {
  const input = await parseJson(c, PatchPin);
  if (input === undefined) return;
  const { userId, agentId, pinId } = c;
  sendJson(
    c.res,
    HTTP_OK,
    toPin(await c.admin.setPinTrusted({ userId, agentId, pinId, ...input })),
  );
}

async function refresh(c: Ctx): Promise<void> {
  const { userId, agentId, pinId } = c;
  sendJson(c.res, HTTP_OK, toPin(await c.admin.refreshPin({ userId, agentId, pinId })));
}

async function remove(c: Ctx): Promise<void> {
  const { userId, agentId, pinId } = c;
  await c.admin.deletePin({ userId, agentId, pinId });
  c.res.writeHead(HTTP_NO_CONTENT).end();
}

async function list(c: Ctx): Promise<void> {
  sendJson(
    c.res,
    HTTP_OK,
    toPins(await c.admin.listPins({ userId: c.userId, agentId: c.agentId })),
  );
}

async function run(c: Ctx, path: string): Promise<void> {
  const method = c.req.method;
  if (AGENT_PIN_REFRESH_PATH.test(path)) return refresh(c);
  if (AGENT_PIN_PATH.test(path)) return method === 'DELETE' ? remove(c) : patch(c);
  return method === 'POST' ? create(c) : list(c);
}

/** The ids in the path; the pin id is empty on the collection route. */
function pathIds(path: string): { agentId: string; pinId: string } | undefined {
  const [, agentId = '', pinId = ''] =
    AGENT_PIN_REFRESH_PATH.exec(path) ??
    AGENT_PIN_PATH.exec(path) ??
    AGENT_PINS_PATH.exec(path) ??
    [];
  return ULID.test(agentId) ? { agentId, pinId } : undefined;
}

/** Whether the agent is the caller's own; answers 404 / 503 and returns false when it is not. */
async function ownsAgent(
  agents: Client<typeof Agents>,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<boolean> {
  try {
    if (await isOwnAgent(agents, userId, agentId)) return true;
    sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
  } catch (err) {
    sendUpstreamError(res, err, 'registry_unavailable');
  }
  return false;
}

/**
 * Handle `GET|POST /v1/agents/:id/pins`, `PATCH|DELETE /v1/agents/:id/pins/:pinId` and
 * `POST /v1/agents/:id/pins/:pinId/refresh`: list, add, trust, refresh and remove the pinned
 * documents of one of the caller's agents through memory-engine. The user is the caller and the
 * agent the one in the path, once the registry returns it as the caller's own. A `path` in the
 * body is forwarded untouched. 404 `not_found` when NATIVE_DEVELOPMENT is off, when memory-engine
 * has retrieval switched off or no KnowledgeAdmin, and for an unknown agent or one owned by
 * another user (no memory-engine call); 400 `invalid_id` / `invalid_body`; 409 `pin_limit`, 413
 * `pin_too_large`, 404 `pin_source_missing` / `pin_not_found`, 422 `pin_unreadable`; 503
 * `pins_unavailable` without a client, 503 / 502 when memory-engine fails. POST answers 201,
 * PATCH and refresh 200, DELETE 204.
 * @param deps - registry agents client, KnowledgeAdmin client and the flag.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 */
async function handleAgentPins(
  deps: AgentPinsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  if (deps.nativeDevelopment !== true) return absent(res);
  const admin = deps.knowledgeAdmin;
  if (admin === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'pins_unavailable', 'pins unavailable');
  }
  const ids = pathIds(path);
  if (ids === undefined) return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  if (!(await ownsAgent(deps.agents, userId, ids.agentId, res))) return;
  try {
    await run({ admin, userId, ...ids, req, res }, path);
  } catch (err) {
    fail(res, err);
  }
}

/**
 * Route a request to the agent pin handlers.
 * @param deps - registry agents client, KnowledgeAdmin client and the flag.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when the request is not a pin route.
 */
export function dispatchAgentPins(
  deps: AgentPinsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isAgentPinsRoute(req.method, path)) return null;
  return handleAgentPins(deps, userId, req, path, res);
}
