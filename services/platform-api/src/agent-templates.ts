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
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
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
import { parseBody as validate } from './validation.js';

export const AGENT_TEMPLATES_PATH = '/v1/me/agent-templates';

export const AGENT_TEMPLATES_RESET_PATH = '/v1/me/agent-templates:reset';

export const AGENT_TEMPLATE_PATH = /^\/v1\/me\/agent-templates\/([^/]+)$/;

export interface AgentTemplatesDeps {
  pool: pg.Pool;
}

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const UTF8_MAX_BYTES = 6;
const ENVELOPE_BYTES = 256;
const MAX_BODY_BYTES =
  (AGENT_TEMPLATE_TITLE_MAX + AGENT_TEMPLATE_DESCRIPTION_MAX + AGENT_TEMPLATE_INSTRUCTIONS_MAX) *
    UTF8_MAX_BYTES +
  ENVELOPE_BYTES;

export function isAgentTemplatesRoute(method: string | undefined, path: string): boolean {
  if (path === AGENT_TEMPLATES_PATH) return method === 'GET' || method === 'POST';
  if (path === AGENT_TEMPLATES_RESET_PATH) return method === 'POST';
  return (method === 'PUT' || method === 'DELETE') && AGENT_TEMPLATE_PATH.test(path);
}

async function parseJson(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<AgentTemplateBody | undefined> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  return validate(AgentTemplateBody, raw, res);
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
  const body = await parseJson(req, res);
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
  const body = await parseJson(req, res);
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

export function isMeRoute(method: string | undefined, path: string): boolean {
  return isAgentTemplatesRoute(method, path) || isToolDefaultsRoute(method, path);
}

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
