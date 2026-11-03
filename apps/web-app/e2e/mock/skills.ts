import {
  BUILTIN_SKILLS,
  MAX_CUSTOM_SKILLS,
  PutAgentSkill,
  SkillBody,
  builtinSkill,
  skillKeyFromName,
  type AgentSkill,
  type Skill,
} from '@magnet/api-contract/skills';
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
const AGENT_SKILLS_PATH = /^\/v1\/agents\/([^/:]+)\/skills$/;
const AGENT_SKILL_PATH = /^\/v1\/agents\/([^/:]+)\/skills\/([^/]+)$/;

/** The user's overrides of built-in skills, by key. */
let overrides = new Map<string, SkillBody>();
/** The user's own skills, oldest first. */
let custom: Skill[] = [];
/** Keys switched off per agent id. */
let off = new Map<string, Set<string>>();

/** Forgets every override, custom skill and per-agent switch. */
export function resetSkills(): void {
  overrides = new Map();
  custom = [];
  off = new Map();
}

/** Every skill as GET lists it: built-ins with overrides applied, then custom ones. */
function listed(): Skill[] {
  const builtins = BUILTIN_SKILLS.map((s) => {
    const override = overrides.get(s.key);
    return { ...s, ...override, builtin: true, customized: override !== undefined };
  });
  return [...builtins, ...custom];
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
  sendJson(res, STATUS_CREATED, custom.at(-1));
}

async function update(req: IncomingMessage, res: ServerResponse, key: string): Promise<void> {
  const body = await parse(req, SkillBody);
  if (!body) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
  if (builtinSkill(key)) overrides.set(key, body);
  else custom = custom.map((s) => (s.key === key ? { ...s, ...body } : s));
  sendJson(
    res,
    STATUS_OK,
    listed().find((s) => s.key === key),
  );
}

function handleOne(req: IncomingMessage, res: ServerResponse, key: string): boolean {
  if (req.method !== 'PUT' && req.method !== 'DELETE') return false;
  if (!listed().some((s) => s.key === key)) {
    sendJson(res, STATUS_NOT_FOUND, { code: 'unknown_skill' });
  } else if (req.method === 'PUT') {
    void update(req, res, key);
  } else {
    if (builtinSkill(key)) overrides.delete(key);
    else custom = custom.filter((s) => s.key !== key);
    res.writeHead(STATUS_NO_CONTENT).end();
  }
  return true;
}

/** Every skill with whether it is on for the agent. */
function agentSkills(agentId: string): AgentSkill[] {
  const offKeys = off.get(agentId) ?? new Set<string>();
  return listed().map(({ key, name, description }) => ({
    key,
    name,
    description,
    enabled: !offKeys.has(key),
  }));
}

async function putAgentSkill(
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
  key: string,
) {
  const body = await parse(req, PutAgentSkill);
  if (!body) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
  const skill = agentSkills(agentId).find((s) => s.key === key);
  if (!skill) return sendJson(res, STATUS_NOT_FOUND, { code: 'unknown_skill' });
  const offKeys = off.get(agentId) ?? new Set<string>();
  if (body.enabled) offKeys.delete(key);
  else offKeys.add(key);
  off.set(agentId, offKeys);
  sendJson(res, STATUS_OK, { ...skill, enabled: body.enabled });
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
 * one), POST /v1/me/skills:reset (built-ins only) and the per-agent switches under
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
    overrides = new Map();
    res.writeHead(STATUS_NO_CONTENT).end();
    return true;
  }
  const hit = SKILL_PATH.exec(pathname);
  if (hit) return handleOne(req, res, decodeURIComponent(hit[1] as string));
  return handleAgent(req, res, pathname);
}
