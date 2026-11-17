import { AGENT_TOOLS_MAX_VERSION } from '@magnet/api-contract';
import {
  BUILTIN_SETUPS,
  CustomSetupKey,
  GENERAL_SETUP_KEY,
  MAX_SAVED_SETUPS,
  PutAgentSetup,
  SETUP_KEY_PATTERN,
  SaveSetupBody,
  type AgentSetupState,
  type SetupItem,
  type SetupPreview,
} from '@magnet/api-contract/setups';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ZodType } from 'zod';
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
  type Handler,
} from './http.js';

const SETUPS_PATH = '/v1/me/setups';
const SETUP_PATH = /^\/v1\/me\/setups\/([^/]+)$/;
const AGENT_SETUP_PATH = /^\/v1\/agents\/([^/]+)\/setup$/;
const AGENT_PREVIEW_PATH = /^\/v1\/agents\/([^/]+)\/setup\/preview$/;
/** A positive decimal integer of at most ten digits. */
const VERSION = /^[1-9]\d{0,9}$/;
/** Definition version of an agent whose setup has never been changed. */
const FIRST_VERSION = 1;

/** The setups the user saved, oldest first. */
let saved: SetupItem[] = [];
/** Sequence number of the next saved key, so a deleted key is never reused. */
let nextSaved = 1;
/** Per agent id: the recorded setup key (null for General) and the active definition version. */
let applied = new Map<string, { key: string | null; version: number }>();

/** Forgets every saved setup and every agent's recorded setup. */
export function resetSetups(): void {
  saved = [];
  nextSaved = 1;
  applied = new Map();
}

/** The built-in setups as GET lists them: General only, with no additions over the defaults. */
function builtins(): SetupItem[] {
  return BUILTIN_SETUPS.filter((s) => s.listed === 'always').map((s) => ({
    key: s.key,
    builtin: true,
    title: s.title,
    description: s.description,
    tools: [],
    skills: [...s.skills],
    subAgents: s.settings.subAgents,
    adds: [],
  }));
}

/** Every setup a caller may choose: the built-ins, then the saved ones. */
function listed(): SetupItem[] {
  return [...builtins(), ...saved];
}

/** The body validated against `schema`, or undefined when it is not JSON or does not match. */
async function parse<T>(req: IncomingMessage, schema: ZodType<T>): Promise<T | undefined> {
  try {
    const parsed = schema.safeParse(JSON.parse(await readBody(req)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function invalidBody(res: ServerResponse): void {
  sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
}

function unknownSetup(res: ServerResponse): void {
  sendJson(res, STATUS_NOT_FOUND, { code: 'unknown_setup' });
}

async function save(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await parse(req, SaveSetupBody);
  if (!body) return invalidBody(res);
  if (saved.length >= MAX_SAVED_SETUPS) {
    return sendJson(res, STATUS_CONFLICT, { code: 'setup_limit' });
  }
  const key = `custom-${fixtureId('saved', nextSaved).toLowerCase()}`;
  nextSaved += 1;
  const { title, description } = body;
  const item: SetupItem = {
    key,
    builtin: false,
    title,
    description,
    tools: [],
    skills: [],
    subAgents: true,
    adds: [],
  };
  saved.push(item);
  sendJson(res, STATUS_CREATED, item);
}

/** Serves DELETE /v1/me/setups/:key: 204 for a saved setup; 404 for a built-in or unknown key. */
function remove(res: ServerResponse, key: string): void {
  if (!CustomSetupKey.safeParse(key).success || !saved.some((s) => s.key === key)) {
    return unknownSetup(res);
  }
  saved = saved.filter((s) => s.key !== key);
  res.writeHead(STATUS_NO_CONTENT).end();
}

/** The agent's recorded setup; an agent never changed is on General at the first version. */
function appliedOf(agentId: string): { key: string | null; version: number } {
  return applied.get(agentId) ?? { key: null, version: FIRST_VERSION };
}

/** The agent's setup as GET and the writes answer it. */
function stateOf(agentId: string): AgentSetupState {
  const { key, version } = appliedOf(agentId);
  const title = listed().find((s) => s.key === (key ?? GENERAL_SETUP_KEY))?.title ?? key ?? '';
  return {
    key,
    title,
    subAgents: true,
    added: [],
    pendingSkills: [],
    definitionVersion: version,
  };
}

function preview(res: ServerResponse, agentId: string, key: string | null): void {
  if (key === null || !SETUP_KEY_PATTERN.test(key)) {
    return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_key' });
  }
  if (!listed().some((s) => s.key === key)) return unknownSetup(res);
  const body: SetupPreview = {
    key,
    adds: [],
    removes: [],
    skillsOn: [],
    skillsOff: [],
    subAgents: true,
    definitionVersion: appliedOf(agentId).version,
  };
  sendJson(res, STATUS_OK, body);
}

/** Records `key` (null for General) on the agent when `expected` is its version, else 409. */
function switchTo(res: ServerResponse, agentId: string, key: string | null, expected: number) {
  const current = appliedOf(agentId);
  if (current.version !== expected) {
    return sendJson(res, STATUS_CONFLICT, { code: 'version_conflict' });
  }
  applied.set(agentId, { key, version: current.version + 1 });
  sendJson(res, STATUS_OK, stateOf(agentId));
}

async function put(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void> {
  const body = await parse(req, PutAgentSetup);
  if (!body) return invalidBody(res);
  if (!listed().some((s) => s.key === body.key)) return unknownSetup(res);
  const key = body.key === GENERAL_SETUP_KEY ? null : body.key;
  switchTo(res, agentId, key, body.expected_version);
}

function clear(res: ServerResponse, agentId: string, raw: string | null): void {
  const expected = raw !== null && VERSION.test(raw) ? Number(raw) : 0;
  if (expected < 1 || expected > AGENT_TOOLS_MAX_VERSION) {
    return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_expected_version' });
  }
  switchTo(res, agentId, null, expected);
}

/** Serves the /v1/agents/:id/setup routes; false when the method does not fit the path. */
function handleAgentSetup(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  const previewHit = AGENT_PREVIEW_PATH.exec(url.pathname);
  if (previewHit) {
    if (req.method !== 'GET') return false;
    preview(res, decodeURIComponent(previewHit[1] as string), url.searchParams.get('key'));
    return true;
  }
  const hit = AGENT_SETUP_PATH.exec(url.pathname);
  if (!hit) return false;
  const agentId = decodeURIComponent(hit[1] as string);
  if (req.method === 'GET') sendJson(res, STATUS_OK, stateOf(agentId));
  else if (req.method === 'PUT') void put(req, res, agentId);
  else if (req.method === 'DELETE') clear(res, agentId, url.searchParams.get('expected_version'));
  else return false;
  return true;
}

/**
 * Serves the setups like platform-api: GET and POST /v1/me/setups (201 `SetupItem`; 409
 * `setup_limit` at the limit), DELETE /v1/me/setups/:key (204; 404 `unknown_setup`) and, per
 * agent, GET /v1/agents/:id/setup, GET .../setup/preview?key=, PUT .../setup and DELETE
 * .../setup?expected_version= (the writes answer 200 with the agent's setup; 409
 * `version_conflict` when the expected definition version is stale). Built-ins are General only.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the setups.
 */
export const handleSetups: Handler = (req, res, url) => {
  const { pathname } = url;
  if (pathname === SETUPS_PATH && req.method === 'GET') {
    sendJson(res, STATUS_OK, { setups: listed() });
    return true;
  }
  if (pathname === SETUPS_PATH && req.method === 'POST') {
    void save(req, res);
    return true;
  }
  const hit = SETUP_PATH.exec(pathname);
  if (hit && req.method === 'DELETE') {
    remove(res, decodeURIComponent(hit[1] as string));
    return true;
  }
  return handleAgentSetup(req, res, url);
};
