import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  PutAgentSkill,
  SKILL_DESCRIPTION_MAX,
  SKILL_INSTRUCTIONS_MAX,
  SKILL_KEY_PATTERN,
  SKILL_NAME_MAX,
  SkillBody,
  builtinSkill,
  skillRequirementKey,
} from '@magnet/api-contract/skills';
import type { Agents } from '@magnet/guard-proto';
import { agentSkills, userSkills, withUserContext } from '@magnet/db';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import type { z } from 'zod';
import { dispatchMe, isMeRoute } from './agent-templates.js';
import {
  dispatchSkillDefaults,
  hiddenSkillKeys,
  isHiddenSkill,
  isSkillDefaultsRoute,
  visibleSkills,
} from './skill-defaults.js';
import {
  createCustom,
  deleteSkill,
  resetBuiltins,
  saveOverride,
  setAgentSkill,
  updateCustom,
} from './skills-store.js';
import { sendUpstreamError } from './upstream-errors.js';

export const SKILLS_PATH = '/v1/me/skills';
export const SKILLS_RESET_PATH = '/v1/me/skills:reset';
export const SKILL_PATH = /^\/v1\/me\/skills\/([^/]+)$/;
export const AGENT_SKILLS_PATH = /^\/v1\/agents\/([^/]+)\/skills$/;
export const AGENT_SKILL_PATH = /^\/v1\/agents\/([^/]+)\/skills\/([^/]+)$/;

export interface SkillsDeps {
  pool: pg.Pool;
  agents: Client<typeof Agents>;
  nativeDevelopment?: boolean | undefined;
}

type RegistryAgent = Awaited<ReturnType<Client<typeof Agents>['getAgent']>>;

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const UTF8_MAX_BYTES = 6;
const ENVELOPE_BYTES = 256;
const MAX_BODY_BYTES =
  (SKILL_NAME_MAX + SKILL_DESCRIPTION_MAX + SKILL_INSTRUCTIONS_MAX) * UTF8_MAX_BYTES +
  ENVELOPE_BYTES;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

interface Ctx {
  deps: SkillsDeps;
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

export function isSkillsRoute(method: string | undefined, path: string): boolean {
  if (path === SKILLS_PATH) return method === 'GET' || method === 'POST';
  if (path === SKILLS_RESET_PATH) return method === 'POST';
  if (SKILL_PATH.test(path)) return method === 'PUT' || method === 'DELETE';
  if (AGENT_SKILLS_PATH.test(path)) return method === 'GET';
  return AGENT_SKILL_PATH.test(path) && method === 'PUT';
}

async function parseBody<T>(c: Ctx, schema: z.ZodType<T>): Promise<T | undefined> {
  let raw: unknown;
  try {
    raw = await readJsonBody(c.req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(c.res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
      return undefined;
    }
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const fields = [...new Set(parsed.error.issues.flatMap((i) => i.path.map(String)))];
  const detail = fields.length > 0 ? fields.join(', ') : 'body';
  sendError(c.res, HTTP_BAD_REQUEST, 'invalid_body', `invalid fields: ${detail}`);
  return undefined;
}

function unknownSkill(res: ServerResponse): void {
  sendError(res, HTTP_NOT_FOUND, 'unknown_skill', 'unknown skill');
}

function inUser<T>(c: Ctx, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  return withUserContext(c.deps.pool, c.userId, fn);
}

interface Scope {
  scope_agent_id: string;
  scope_agent_name: string | null;
}

const SCOPED_SQL = `SELECT key, scope_agent_id FROM runtime.user_skills
  WHERE user_id = $1 AND builtin = false AND scope_agent_id IS NOT NULL`;

async function scopeAgentName(c: Ctx, agentId: string): Promise<string | null> {
  try {
    const agent = await c.deps.agents.getAgent({
      userId: c.userId,
      agentId,
      includeArchived: true,
    });
    return agent.name !== '' ? agent.name : null;
  } catch {
    return null;
  }
}

async function scopesByKey(c: Ctx): Promise<Map<string, Scope>> {
  const res = await inUser(c, (client) =>
    client.query<{ key: string; scope_agent_id: string | null }>(SCOPED_SQL, [c.userId]),
  );
  const scoped = res.rows.flatMap((r) =>
    r.scope_agent_id ? [{ key: r.key, id: r.scope_agent_id }] : [],
  );
  const ids = [...new Set(scoped.map((s) => s.id))];
  const names = new Map(
    await Promise.all(ids.map(async (id) => [id, await scopeAgentName(c, id)] as const)),
  );
  return new Map(
    scoped.map((s) => [s.key, { scope_agent_id: s.id, scope_agent_name: names.get(s.id) ?? null }]),
  );
}

function withScope<T extends { key: string }>(
  skills: T[],
  scopes: Map<string, Scope>,
): (T & Partial<Scope>)[] {
  return skills.map((s) => ({ ...s, ...scopes.get(s.key) }));
}

async function listSkills(c: Ctx): Promise<void> {
  const skills = await inUser(c, (client) => userSkills(client, c.userId));
  sendJson(c.res, HTTP_OK, {
    skills: withScope(visibleSkills(c.deps, skills), await scopesByKey(c)),
  });
}

const REFUSALS = {
  invalid_name: [HTTP_BAD_REQUEST, 'invalid_body', 'invalid fields: name'],
  name_taken: [HTTP_CONFLICT, 'skill_name_taken', 'a skill with this name exists'],
  limit: [HTTP_CONFLICT, 'skill_limit', 'too many custom skills'],
  reserved: [HTTP_CONFLICT, 'reserved_key', 'this name is reserved for a built-in skill'],
} as const;

async function addCustom(c: Ctx): Promise<void> {
  const body = await parseBody(c, SkillBody);
  if (body === undefined) return;
  const made = await inUser(c, (client) => createCustom(client, c.userId, body));
  if (typeof made !== 'string') return sendJson(c.res, HTTP_CREATED, made);
  const [status, code, message] = REFUSALS[made];
  sendError(c.res, status, code, message);
}

async function putSkill(c: Ctx, key: string): Promise<void> {
  const def = builtinSkill(key);
  if (isHiddenSkill(c.deps, key)) return unknownSkill(c.res);
  if (def === undefined && !SKILL_KEY_PATTERN.test(key)) return unknownSkill(c.res);
  const body = await parseBody(c, SkillBody);
  if (body === undefined) return;
  const saved = await inUser(c, (client) =>
    def === undefined
      ? updateCustom(client, c.userId, key, body)
      : saveOverride(client, c.userId, def, body),
  );
  if (saved === undefined) return unknownSkill(c.res);
  sendJson(c.res, HTTP_OK, saved);
}

async function removeSkill(c: Ctx, key: string): Promise<void> {
  const builtin = builtinSkill(key) !== undefined;
  if (isHiddenSkill(c.deps, key)) return unknownSkill(c.res);
  if (!builtin && !SKILL_KEY_PATTERN.test(key)) return unknownSkill(c.res);
  const deleted = await inUser(c, (client) => deleteSkill(client, c.userId, key));
  if (!builtin && !deleted) return unknownSkill(c.res);
  c.res.writeHead(HTTP_NO_CONTENT).end();
}

async function resetAll(c: Ctx): Promise<void> {
  await inUser(c, (client) => resetBuiltins(client, c.userId, hiddenSkillKeys(c.deps)));
  c.res.writeHead(HTTP_NO_CONTENT).end();
}

async function ownAgent(c: Ctx, agentId: string): Promise<RegistryAgent | undefined> {
  if (!ULID.test(agentId)) {
    sendError(c.res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
    return undefined;
  }
  try {
    return await c.deps.agents.getAgent({ userId: c.userId, agentId });
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) {
      sendError(c.res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
    } else {
      sendUpstreamError(c.res, err, 'registry_unavailable');
    }
    return undefined;
  }
}

function grantedOf(agent: RegistryAgent): Set<string> {
  return new Set(
    agent.tools.flatMap((t) => t.actions.map((a) => skillRequirementKey(t.toolId, a))),
  );
}

async function listAgentSkills(c: Ctx, agentId: string): Promise<void> {
  const agent = await ownAgent(c, agentId);
  if (agent === undefined) return;
  const granted = grantedOf(agent);
  const skills = await inUser(c, (client) => agentSkills(client, c.userId, agentId, granted));
  sendJson(c.res, HTTP_OK, {
    skills: withScope(visibleSkills(c.deps, skills), await scopesByKey(c)),
  });
}

async function putAgentSkill(c: Ctx, agentId: string, key: string): Promise<void> {
  if (isHiddenSkill(c.deps, key)) return unknownSkill(c.res);
  const body = await parseBody(c, PutAgentSkill);
  if (body === undefined || (await ownAgent(c, agentId)) === undefined) return;
  const saved = await inUser(c, (client) =>
    setAgentSkill(client, c.userId, agentId, key, body.enabled),
  );
  if (saved === undefined) return unknownSkill(c.res);
  sendJson(c.res, HTTP_OK, saved);
}

function dispatchAgent(c: Ctx, path: string): Promise<void> {
  const [, agentId, key] = AGENT_SKILL_PATH.exec(path) ?? [];
  if (agentId !== undefined) return putAgentSkill(c, agentId, key ?? '');
  return listAgentSkills(c, AGENT_SKILLS_PATH.exec(path)?.[1] ?? '');
}

export function dispatchSkills(
  deps: SkillsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isSkillsRoute(req.method, path)) return null;
  const c = { deps, userId, req, res };
  if (path === SKILLS_RESET_PATH) return resetAll(c);
  if (path === SKILLS_PATH) return req.method === 'GET' ? listSkills(c) : addCustom(c);
  const key = SKILL_PATH.exec(path)?.[1];
  if (key === undefined) return dispatchAgent(c, path);
  return req.method === 'PUT' ? putSkill(c, key) : removeSkill(c, key);
}

export function isUserSettingsRoute(method: string | undefined, path: string): boolean {
  return (
    isMeRoute(method, path) || isSkillsRoute(method, path) || isSkillDefaultsRoute(method, path)
  );
}

export function dispatchUserSettings(
  deps: SkillsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  return (
    dispatchMe(deps, userId, req, path, res) ??
    dispatchSkills(deps, userId, req, path, res) ??
    dispatchSkillDefaults(deps, userId, req, path, res)
  );
}
