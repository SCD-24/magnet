import {
  AgentTemplateBody,
  BUILTIN_AGENT_TEMPLATES,
  MAX_CUSTOM_TEMPLATES,
  builtinAgentTemplate,
  type AgentTemplate,
} from '@magnet/api-contract/agent-templates';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fixtureId } from './ids.js';
import {
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_CREATED,
  STATUS_NOT_FOUND,
  STATUS_NO_CONTENT,
  STATUS_OK,
  readBody,
  sendJson,
} from './http.js';

const TEMPLATES_PATH = '/v1/me/agent-templates';
const RESET_PATH = '/v1/me/agent-templates:reset';
const TEMPLATE_PATH = /^\/v1\/me\/agent-templates\/([^/]+)$/;
/** Setup a custom definition carries when its body names none. */
const DEFAULT_SETUP_KEY = 'general';

/** The user's overrides of built-in definitions, by key. */
let overrides = new Map<string, AgentTemplateBody>();
/** The user's own definitions, oldest first. */
let custom: AgentTemplate[] = [];
/** Sequence number of the next custom key, so a deleted key is never reused. */
let nextCustom = 1;

/** Forgets every override and custom definition. */
export function resetAgentTemplates(): void {
  overrides = new Map();
  custom = [];
  nextCustom = 1;
}

/** Every definition as GET lists it: built-ins with overrides applied, then custom ones. */
function listed(): AgentTemplate[] {
  const builtins = BUILTIN_AGENT_TEMPLATES.map((t) => {
    const override = overrides.get(t.key);
    return { ...t, ...override, builtin: true, customized: override !== undefined };
  });
  return [...builtins, ...custom];
}

async function parseBody(req: IncomingMessage): Promise<AgentTemplateBody | undefined> {
  try {
    const parsed = AgentTemplateBody.safeParse(JSON.parse(await readBody(req)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

async function create(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await parseBody(req);
  if (!body) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
  if (custom.length >= MAX_CUSTOM_TEMPLATES) {
    return sendJson(res, STATUS_CONFLICT, { code: 'template_limit' });
  }
  const key = `custom-${fixtureId('template', nextCustom)}`;
  nextCustom += 1;
  const setupKey = body.setupKey ?? DEFAULT_SETUP_KEY;
  const template = { key, builtin: false, customized: false, ...body, setupKey };
  custom.push({ ...template, cardDescription: '', handleHint: 'my-agent' });
  sendJson(res, STATUS_CREATED, custom.at(-1));
}

async function update(req: IncomingMessage, res: ServerResponse, key: string): Promise<void> {
  const body = await parseBody(req);
  if (!body) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
  if (builtinAgentTemplate(key)) overrides.set(key, body);
  else custom = custom.map((t) => (t.key === key ? { ...t, ...body } : t));
  sendJson(
    res,
    STATUS_OK,
    listed().find((t) => t.key === key),
  );
}

function remove(res: ServerResponse, key: string): void {
  if (builtinAgentTemplate(key)) overrides.delete(key);
  else custom = custom.filter((t) => t.key !== key);
  res.writeHead(STATUS_NO_CONTENT).end();
}

/** Whether the user has a definition with this key. */
function known(key: string): boolean {
  return listed().some((t) => t.key === key);
}

function handleOne(req: IncomingMessage, res: ServerResponse, key: string): boolean {
  if (req.method !== 'PUT' && req.method !== 'DELETE') return false;
  if (!known(key)) sendJson(res, STATUS_NOT_FOUND, { code: 'unknown_template' });
  else if (req.method === 'PUT') void update(req, res, key);
  else remove(res, key);
  return true;
}

/**
 * Serves the agent definitions like platform-api: GET and POST /v1/me/agent-templates (409
 * `template_limit` at the limit), PUT and DELETE /v1/me/agent-templates/:key (DELETE resets a
 * built-in, removes a custom one) and POST /v1/me/agent-templates:reset (built-ins only).
 * @param req - the request.
 * @param res - the response.
 * @param pathname - request path.
 * @returns true when the route belongs to the agent definitions.
 */
export function handleAgentTemplates(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): boolean {
  if (pathname === TEMPLATES_PATH && req.method === 'GET') {
    sendJson(res, STATUS_OK, { templates: listed() });
    return true;
  }
  if (pathname === TEMPLATES_PATH && req.method === 'POST') {
    void create(req, res);
    return true;
  }
  if (pathname === RESET_PATH && req.method === 'POST') {
    overrides = new Map();
    res.writeHead(STATUS_NO_CONTENT).end();
    return true;
  }
  const hit = TEMPLATE_PATH.exec(pathname);
  return hit ? handleOne(req, res, decodeURIComponent(hit[1] as string)) : false;
}
