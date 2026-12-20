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

export const AGENT_PINS_PATH = /^\/v1\/agents\/([^/]+)\/pins$/;
export const AGENT_PIN_PATH = /^\/v1\/agents\/([^/]+)\/pins\/([^/]+)$/;
export const AGENT_PIN_REFRESH_PATH = /^\/v1\/agents\/([^/]+)\/pins\/([^/]+)\/refresh$/;

export interface AgentPinsDeps {
  agents: Client<typeof Agents>;
  knowledgeAdmin?: Client<typeof KnowledgeAdmin> | undefined;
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
const UTF8_MAX_BYTES = 6;
const ENVELOPE_BYTES = 256;
const MAX_BODY_BYTES = (PIN_MAX_CHARS_EACH + PIN_TITLE_MAX) * UTF8_MAX_BYTES + ENVELOPE_BYTES;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const RETRIEVAL_OFF = 'retrieval_off';

const PIN_STATUS: Record<PinErrorCode, number> = {
  pin_limit: HTTP_CONFLICT,
  pin_too_large: HTTP_TOO_LARGE,
  pin_source_missing: HTTP_NOT_FOUND,
  pin_unreadable: HTTP_UNPROCESSABLE,
  pin_not_found: HTTP_NOT_FOUND,
};

export function isAgentPinsRoute(method: string | undefined, path: string): boolean {
  if (AGENT_PINS_PATH.test(path)) return method === 'GET' || method === 'POST';
  if (AGENT_PIN_REFRESH_PATH.test(path)) return method === 'POST';
  return AGENT_PIN_PATH.test(path) && (method === 'PATCH' || method === 'DELETE');
}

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

interface Ctx {
  admin: Client<typeof KnowledgeAdmin>;
  userId: string;
  agentId: string;
  pinId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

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

function pathIds(path: string): { agentId: string; pinId: string } | undefined {
  const [, agentId = '', pinId = ''] =
    AGENT_PIN_REFRESH_PATH.exec(path) ??
    AGENT_PIN_PATH.exec(path) ??
    AGENT_PINS_PATH.exec(path) ??
    [];
  return ULID.test(agentId) ? { agentId, pinId } : undefined;
}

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
