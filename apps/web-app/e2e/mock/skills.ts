import {
  BUILTIN_SKILLS,
  MAX_CUSTOM_SKILLS,
  NATIVE_DEVELOPMENT_SKILL_KEYS,
  PutAgentSkill,
  PutSkillDefault,
  SkillBody,
  builtinSkill,
  skillKeyFromName,
  type AgentSkill,
  type Skill,
} from '@magnet/api-contract/skills';
import { SkillRollbackRequest, type SkillVersion } from '@magnet/api-contract';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ZodType } from 'zod';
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

const SKILLS_PATH = '/v1/me/skills';
const RESET_PATH = '/v1/me/skills:reset';
const SKILL_PATH = /^\/v1\/me\/skills\/([^/:]+)$/;
const HISTORY_PATH = /^\/v1\/me\/skills\/([^/:]+)\/(versions|rollback)$/;
const DEFAULT_PATH = /^\/v1\/me\/skills\/([^/:]+)\/default$/;
const WIDEN_PATH = /^\/v1\/me\/skills\/([^/:]+)\/widen$/;
const AGENT_SKILLS_PATH = /^\/v1\/agents\/([^/:]+)\/skills$/;
const AGENT_SKILL_PATH = /^\/v1\/agents\/([^/:]+)\/skills\/([^/]+)$/;

/** Whether a key is a development-workflow or engineering pattern key, hidden while NATIVE_DEVELOPMENT is off. */
function isFlaggedKey(key: string): boolean {
  return (NATIVE_DEVELOPMENT_SKILL_KEYS as readonly string[]).includes(key);
}

/**
 * The built-in skill with a key, or undefined for a development-workflow or engineering pattern
 * key, or any other.
 */
function visibleBuiltin(key: string): ReturnType<typeof builtinSkill> {
  return isFlaggedKey(key) ? undefined : builtinSkill(key);
}

/** The user's overrides of built-in skills, by key. */
let overrides = new Map<string, SkillBody>();
/** The user's own skills, oldest first. */
let custom: Skill[] = [];
/** The switches the user set per agent id, by skill key. */
let chosen = new Map<string, Map<string, boolean>>();
/** The user's default per skill key, set through PUT /v1/me/skills/:key/default. */
let defaults = new Map<string, boolean>();
/** Saved versions per skill key, oldest first. */
let history = new Map<string, SkillVersion[]>();

/** Forgets every override, custom skill and per-agent switch. */
export function resetSkills(): void {
  overrides = new Map();
  custom = [];
  chosen = new Map();
  defaults = new Map();
  history = new Map();
}

/** A copy of `skill` with its scope removed, so it reads as unscoped (the scope fields missing). */
function unscoped(skill: Skill): Skill {
  const copy: Skill = { ...skill };
  delete copy.scope_agent_id;
  delete copy.scope_agent_name;
  return copy;
}

/** Appends a version with `texts` to the history of `key`. */
function record(key: string, texts: SkillBody, origin: SkillVersion['origin']): void {
  const saved = history.get(key) ?? [];
  const version = saved.length + 1;
  const created_at = new Date().toISOString();
  history.set(key, [...saved, { ...texts, version, origin, created_at }]);
}

/** The skill with its `defaultEnabled`: the user's default, else the skill's own (on). */
function withDefault(skill: Skill): Skill {
  return { ...skill, defaultEnabled: defaults.get(skill.key) ?? true };
}

/**
 * Every skill as GET lists it: built-ins with overrides applied, then custom ones.
 * The mock stands for a deployment with NATIVE_DEVELOPMENT off, so no development-workflow or
 * engineering pattern key.
 */
function listed(): Skill[] {
  const builtins = BUILTIN_SKILLS.filter((s) => !isFlaggedKey(s.key)).map((s) => {
    const override = overrides.get(s.key);
    return { ...s, ...override, builtin: true, customized: override !== undefined };
  });
  return [...builtins, ...custom].map(withDefault);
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

/** Why a new skill keyed `key` is refused, or undefined when it can be added. */
function refusal(key: string | undefined): string | undefined {
  if (key === undefined) return 'invalid_body';
  if (listed().some((s) => s.key === key)) return 'skill_name_taken';
  return custom.length >= MAX_CUSTOM_SKILLS ? 'skill_limit' : undefined;
}

async function create(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await parse(req, SkillBody);
  if (!body) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
  const key = skillKeyFromName(body.name);
  const refused = refusal(key);
  if (refused === 'invalid_body') return sendJson(res, STATUS_BAD_REQUEST, { code: refused });
  if (refused) return sendJson(res, STATUS_CONFLICT, { code: refused });
  custom.push({ key: key as string, builtin: false, customized: false, ...body });
  record(key as string, body, 'user');
  sendJson(res, STATUS_CREATED, custom.at(-1));
}

/** Makes `body` the current texts of the skill `key`. */
function apply(key: string, body: SkillBody): void {
  if (visibleBuiltin(key)) overrides.set(key, body);
  else custom = custom.map((s) => (s.key === key ? { ...s, ...body } : s));
}

async function update(req: IncomingMessage, res: ServerResponse, key: string): Promise<void> {
  const body = await parse(req, SkillBody);
  if (!body) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
  apply(key, body);
  record(key, body, 'user');
  sendJson(
    res,
    STATUS_OK,
    listed().find((s) => s.key === key),
  );
}

async function rollback(req: IncomingMessage, res: ServerResponse, key: string): Promise<void> {
  const body = await parse(req, SkillRollbackRequest);
  if (!body) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
  const found = history.get(key)?.find((v) => v.version === body.version);
  if (!found) return sendJson(res, STATUS_NOT_FOUND, { code: 'unknown_version' });
  const { name, description, instructions } = found;
  const texts = SkillBody.parse({ name, description, instructions });
  apply(key, texts);
  record(key, texts, 'rollback');
  sendJson(
    res,
    STATUS_OK,
    listed().find((s) => s.key === key),
  );
}

/** Serves POST /v1/me/skills/:key/widen: 204 for any known key, scoped or not; 404 otherwise. */
function handleWiden(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  const hit = WIDEN_PATH.exec(pathname);
  if (!hit || req.method !== 'POST') return false;
  const key = decodeURIComponent(hit[1] as string);
  if (!listed().some((s) => s.key === key)) {
    sendJson(res, STATUS_NOT_FOUND, { code: 'unknown_skill' });
  } else {
    custom = custom.map((s) => (s.key === key ? unscoped(s) : s));
    res.writeHead(STATUS_NO_CONTENT).end();
  }
  return true;
}

async function putDefault(req: IncomingMessage, res: ServerResponse, key: string): Promise<void> {
  const body = await parse(req, PutSkillDefault);
  if (!body) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
  defaults.set(key, body.enabled);
  sendJson(
    res,
    STATUS_OK,
    listed().find((s) => s.key === key),
  );
}

/**
 * Serves PUT and DELETE /v1/me/skills/:key/default: PUT answers the skill with `defaultEnabled`
 * set, DELETE answers 204 and returns the skill to its own default; 404 `unknown_skill` for a
 * key the user has no skill for.
 */
function handleDefault(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  const hit = DEFAULT_PATH.exec(pathname);
  if (!hit || (req.method !== 'PUT' && req.method !== 'DELETE')) return false;
  const key = decodeURIComponent(hit[1] as string);
  if (!listed().some((s) => s.key === key)) {
    sendJson(res, STATUS_NOT_FOUND, { code: 'unknown_skill' });
  } else if (req.method === 'PUT') {
    void putDefault(req, res, key);
  } else {
    defaults.delete(key);
    res.writeHead(STATUS_NO_CONTENT).end();
  }
  return true;
}

/** Serves GET /v1/me/skills/:key/versions (newest first) and POST .../rollback. */
function handleHistory(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  const hit = HISTORY_PATH.exec(pathname);
  if (!hit) return false;
  const [, raw, action] = hit as unknown as [string, string, string];
  const key = decodeURIComponent(raw);
  const isGet = action === 'versions' && req.method === 'GET';
  if (!isGet && !(action === 'rollback' && req.method === 'POST')) return false;
  if (!listed().some((s) => s.key === key)) {
    sendJson(res, STATUS_NOT_FOUND, { code: 'unknown_skill' });
  } else if (isGet) {
    sendJson(res, STATUS_OK, { versions: [...(history.get(key) ?? [])].reverse() });
  } else {
    void rollback(req, res, key);
  }
  return true;
}

function handleOne(req: IncomingMessage, res: ServerResponse, key: string): boolean {
  if (req.method !== 'PUT' && req.method !== 'DELETE') return false;
  if (!listed().some((s) => s.key === key)) {
    sendJson(res, STATUS_NOT_FOUND, { code: 'unknown_skill' });
  } else if (req.method === 'PUT') {
    void update(req, res, key);
  } else {
    const def = visibleBuiltin(key);
    if (def) record(key, def, 'reset');
    if (def) overrides.delete(key);
    else custom = custom.filter((s) => s.key !== key);
    if (!def) history.delete(key);
    res.writeHead(STATUS_NO_CONTENT).end();
  }
  return true;
}

/** Every skill with whether it is on for the agent: its own switch, else the user's default. */
function agentSkills(agentId: string): AgentSkill[] {
  const own = chosen.get(agentId);
  return listed().map(({ key, name, description, defaultEnabled }) => {
    const set = own?.get(key);
    const enabled = set ?? defaultEnabled ?? true;
    return { key, name, description, enabled, source: set === undefined ? 'default' : 'user' };
  });
}

async function putAgentSkill(
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
  key: string,
) {
  const body = await parse(req, PutAgentSkill);
  if (!body) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
  if (!agentSkills(agentId).some((s) => s.key === key)) {
    return sendJson(res, STATUS_NOT_FOUND, { code: 'unknown_skill' });
  }
  chosen.set(agentId, (chosen.get(agentId) ?? new Map()).set(key, body.enabled));
  const skill = agentSkills(agentId).find((s) => s.key === key);
  sendJson(res, STATUS_OK, skill);
}

/** Serves GET and PUT /v1/agents/:id/skills[/:key]. */
function handleAgent(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  const list = AGENT_SKILLS_PATH.exec(pathname);
  if (list && req.method === 'GET') {
    sendJson(res, STATUS_OK, { skills: agentSkills(decodeURIComponent(list[1] as string)) });
    return true;
  }
  const one = AGENT_SKILL_PATH.exec(pathname);
  if (!one || req.method !== 'PUT') return false;
  const [, agentId, key] = one as unknown as [string, string, string];
  void putAgentSkill(req, res, decodeURIComponent(agentId), decodeURIComponent(key));
  return true;
}

/**
 * Serves the skills like platform-api: GET and POST /v1/me/skills (409 `skill_name_taken` /
 * `skill_limit`), PUT and DELETE /v1/me/skills/:key (DELETE resets a built-in, removes a custom
 * one), GET .../versions and POST .../rollback, POST /v1/me/skills:reset (built-ins only) and the per-agent switches under
 * /v1/agents/:id/skills.
 * @param req - the request.
 * @param res - the response.
 * @param pathname - request path.
 * @returns true when the route belongs to the skills.
 */
export function handleSkills(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  if (pathname === SKILLS_PATH && req.method === 'GET') {
    sendJson(res, STATUS_OK, { skills: listed() });
    return true;
  }
  if (pathname === SKILLS_PATH && req.method === 'POST') {
    void create(req, res);
    return true;
  }
  if (pathname === RESET_PATH && req.method === 'POST') {
    for (const key of overrides.keys()) record(key, visibleBuiltin(key) as SkillBody, 'reset');
    overrides = new Map();
    res.writeHead(STATUS_NO_CONTENT).end();
    return true;
  }
  if (handleHistory(req, res, pathname)) return true;
  if (handleWiden(req, res, pathname) || handleDefault(req, res, pathname)) return true;
  const hit = SKILL_PATH.exec(pathname);
  if (hit) return handleOne(req, res, decodeURIComponent(hit[1] as string));
  return handleAgent(req, res, pathname);
}
