import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  AGENT_TEMPLATE_DESCRIPTION_MAX,
  AGENT_TEMPLATE_INSTRUCTIONS_MAX,
  AGENT_TEMPLATE_TITLE_MAX,
  AgentTemplateBody,
  CustomAgentTemplateKey,
  builtinAgentTemplate,
} from '@magnet/api-contract/agent-templates';
import { withUserContext } from '@magnet/db';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import {
  createCustom,
  deleteRow,
  readTemplates,
  resetBuiltins,
  saveOverride,
  updateCustom,
} from './agent-templates-store.js';
import { dispatchMeSettings, isToolDefaultsRoute } from './tool-defaults.js';

/** Path of the template list (GET) and of adding a custom template (POST). */
export const AGENT_TEMPLATES_PATH = '/v1/me/agent-templates';

/** Path of resetting every built-in template to its default (POST). */
export const AGENT_TEMPLATES_RESET_PATH = '/v1/me/agent-templates:reset';

/** Path of one template (PUT, DELETE); capture 1 is the template key. */
export const AGENT_TEMPLATE_PATH = /^\/v1\/me\/agent-templates\/([^/]+)$/;

/** Dependencies of the agent template routes. */
export interface AgentTemplatesDeps {
  pool: pg.Pool;
}

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
/** Longest JSON encoding of one character: a six-byte `\uXXXX` escape. */
const UTF8_MAX_BYTES = 6;
/** Room for the JSON braces, the keys and escapes' overhead. */
const ENVELOPE_BYTES = 256;
/** Bytes of a JSON body holding the longest texts. */
const MAX_BODY_BYTES =
  (AGENT_TEMPLATE_TITLE_MAX + AGENT_TEMPLATE_DESCRIPTION_MAX + AGENT_TEMPLATE_INSTRUCTIONS_MAX) *
    UTF8_MAX_BYTES +
  ENVELOPE_BYTES;

/**
 * Whether a request is one of the agent template routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isAgentTemplatesRoute(method: string | undefined, path: string): boolean {
  if (path === AGENT_TEMPLATES_PATH) return method === 'GET' || method === 'POST';
  if (path === AGENT_TEMPLATES_RESET_PATH) return method === 'POST';
  return (method === 'PUT' || method === 'DELETE') && AGENT_TEMPLATE_PATH.test(path);
}

/** The parsed JSON body; null after answering 413, undefined when it is not JSON. */
async function readBody(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (!(err instanceof BodyTooLargeError)) return undefined;
    sendError(res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
    return null;
  }
}

/** The validated body, or undefined after answering 400 (naming the bad fields) / 413. */
async function parseBody(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<AgentTemplateBody | undefined> {
  const raw = await readBody(req, res);
  if (raw === null) return undefined;
  const parsed = AgentTemplateBody.safeParse(raw);
  if (parsed.success) return parsed.data;
  const fields = [...new Set(parsed.error.issues.flatMap((i) => i.path.map(String)))];
  const detail = fields.length > 0 ? fields.join(', ') : 'body';
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', `invalid fields: ${detail}`);
  return undefined;
}

function unknownTemplate(res: ServerResponse): void {
  sendError(res, HTTP_NOT_FOUND, 'unknown_template', 'unknown agent template');
}

function noContent(res: ServerResponse): void {
  res.writeHead(HTTP_NO_CONTENT).end();
}

async function listTemplates(deps: AgentTemplatesDeps, userId: string, res: ServerResponse) {
  const templates = await withUserContext(deps.pool, userId, readTemplates);
  sendJson(res, HTTP_OK, { templates });
}

async function addCustom(
  deps: AgentTemplatesDeps,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await parseBody(req, res);
  if (body === undefined) return;
  const made = await withUserContext(deps.pool, userId, (c) => createCustom(c, userId, body));
  if (made === null) {
    return sendError(res, HTTP_CONFLICT, 'template_limit', 'too many custom agent templates');
  }
  sendJson(res, HTTP_CREATED, made);
}

async function putTemplate(
  deps: AgentTemplatesDeps,
  userId: string,
  key: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const def = builtinAgentTemplate(key);
  if (def === undefined && !CustomAgentTemplateKey.safeParse(key).success) {
    return unknownTemplate(res);
  }
  const body = await parseBody(req, res);
  if (body === undefined) return;
  const saved = await withUserContext(deps.pool, userId, (c) =>
    def === undefined ? updateCustom(c, key, body) : saveOverride(c, def, body),
  );
  if (saved === undefined) return unknownTemplate(res);
  sendJson(res, HTTP_OK, saved);
}

async function deleteTemplate(
  deps: AgentTemplatesDeps,
  userId: string,
  key: string,
  res: ServerResponse,
): Promise<void> {
  const builtin = builtinAgentTemplate(key) !== undefined;
  if (!builtin && !CustomAgentTemplateKey.safeParse(key).success) return unknownTemplate(res);
  const deleted = await withUserContext(deps.pool, userId, (c) => deleteRow(c, key));
  if (!builtin && !deleted) return unknownTemplate(res);
  noContent(res);
}

async function resetAll(deps: AgentTemplatesDeps, userId: string, res: ServerResponse) {
  await withUserContext(deps.pool, userId, resetBuiltins);
  noContent(res);
}

/**
 * Handle the agent template routes: `GET /v1/me/agent-templates` (built-ins with the caller's
 * overrides applied, then custom templates), `POST /v1/me/agent-templates` (add a custom one; 409
 * at the limit), `PUT /v1/me/agent-templates/:key` (override a built-in or edit a custom one),
 * `DELETE /v1/me/agent-templates/:key` (reset a built-in, idempotent; remove a custom one) and
 * `POST /v1/me/agent-templates:reset` (reset every built-in; custom ones stay). Rows are per user
 * under row-level security; existing agents are never touched.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when no template route matches.
 */
export function dispatchAgentTemplates(
  deps: AgentTemplatesDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isAgentTemplatesRoute(req.method, path)) return null;
  if (path === AGENT_TEMPLATES_RESET_PATH) return resetAll(deps, userId, res);
  if (path === AGENT_TEMPLATES_PATH) {
    return req.method === 'GET'
      ? listTemplates(deps, userId, res)
      : addCustom(deps, userId, req, res);
  }
  const key = AGENT_TEMPLATE_PATH.exec(path)?.[1] ?? '';
  if (req.method === 'PUT') return putTemplate(deps, userId, key, req, res);
  return deleteTemplate(deps, userId, key, res);
}

/**
 * Whether a request is an agent template or tool default route (system guidance is matched by
 * the feature route matcher).
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isMeRoute(method: string | undefined, path: string): boolean {
  return isAgentTemplatesRoute(method, path) || isToolDefaultsRoute(method, path);
}

/**
 * The `/v1/me` settings routes: agent templates, then system guidance and tool defaults.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when none matches.
 */
export function dispatchMe(
  deps: AgentTemplatesDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  return (
    dispatchAgentTemplates(deps, userId, req, path, res) ??
    dispatchMeSettings(deps, userId, req, path, res)
  );
}
