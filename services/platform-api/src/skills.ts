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

/** Path of the skill list (GET) and of adding a custom skill (POST). */
export const SKILLS_PATH = '/v1/me/skills';
/** Path of resetting every built-in skill to its default (POST). */
export const SKILLS_RESET_PATH = '/v1/me/skills:reset';
/** Path of one skill (PUT, DELETE); capture 1 is the skill key. */
export const SKILL_PATH = /^\/v1\/me\/skills\/([^/]+)$/;
/** Path of an agent's skills (GET); capture 1 is the agent id. */
export const AGENT_SKILLS_PATH = /^\/v1\/agents\/([^/]+)\/skills$/;
/** Path of one skill of an agent (PUT); captures: agent id, skill key. */
export const AGENT_SKILL_PATH = /^\/v1\/agents\/([^/]+)\/skills\/([^/]+)$/;

/** Dependencies of the skill routes. */
export interface SkillsDeps {
  pool: pg.Pool;
  /** Registry Agents client, used to confirm the caller owns the agent. */
  agents: Client<typeof Agents>;
  /** NATIVE_DEVELOPMENT; while off, the dev and engineering pattern skill keys are hidden. */
  nativeDevelopment?: boolean | undefined;
}

/** An agent as the registry answers it. */
type RegistryAgent = Awaited<ReturnType<Client<typeof Agents>['getAgent']>>;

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
  (SKILL_NAME_MAX + SKILL_DESCRIPTION_MAX + SKILL_INSTRUCTIONS_MAX) * UTF8_MAX_BYTES +
  ENVELOPE_BYTES;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** One request to a skill route. */
interface Ctx {
  deps: SkillsDeps;
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

/**
 * Whether a request is one of the skill routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isSkillsRoute(method: string | undefined, path: string): boolean {
  if (path === SKILLS_PATH) return method === 'GET' || method === 'POST';
  if (path === SKILLS_RESET_PATH) return method === 'POST';
  if (SKILL_PATH.test(path)) return method === 'PUT' || method === 'DELETE';
  if (AGENT_SKILLS_PATH.test(path)) return method === 'GET';
  return AGENT_SKILL_PATH.test(path) && method === 'PUT';
}

/** The validated body, or undefined after answering 400 (naming the bad fields) / 413. */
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

/** The scope fields of a custom skill scoped to an agent. */
interface Scope {
  scope_agent_id: string;
  scope_agent_name: string | null;
}

const SCOPED_SQL = `SELECT key, scope_agent_id FROM runtime.user_skills
  WHERE user_id = $1 AND builtin = false AND scope_agent_id IS NOT NULL`;

/** The name of an agent the registry knows for the caller; null when it is gone or unnamed. */
async function scopeAgentName(c: Ctx, agentId: string): Promise<string | null> {
  try {
    const agent = await c.deps.agents.getAgent({
      userId: c.userId,
      agentId,
      includeArchived: true,
    });
    return agent.name !== '' ? agent.name : null;
  } catch {
    // The name is optional: a missing agent or a registry failure leaves it null.
    return null;
  }
}

/**
 * The scope fields of every custom skill scoped to an agent, by skill key. Unscoped skills are
 * left out.
 */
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

/** The skills with their scope fields added where the skill is scoped to an agent. */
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

/** The caller's agent; undefined after answering 404 (or the upstream failure) when not theirs. */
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

/** The requirement keys an agent's grants hold: `<tool_id>:<action>` of each granted action. */
function grantedOf(agent: RegistryAgent): Set<string> {
  return new Set(
    agent.tools.flatMap((t) => t.actions.map((a) => skillRequirementKey(t.toolId, a))),
  );
}

/**
 * Every visible skill of the agent with `source` and `missing`. `missing` lists the requirements
 * not in the agent's grants (its spec grants); runtime availability gates (the computer off, no
 * search key) are not reflected, so a skill with no `missing` can still be unusable on a turn
 * where a gate hides its tool.
 */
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

/** Route `/v1/agents/:id/skills` and `/v1/agents/:id/skills/:key`. */
function dispatchAgent(c: Ctx, path: string): Promise<void> {
  const [, agentId, key] = AGENT_SKILL_PATH.exec(path) ?? [];
  if (agentId !== undefined) return putAgentSkill(c, agentId, key ?? '');
  return listAgentSkills(c, AGENT_SKILLS_PATH.exec(path)?.[1] ?? '');
}

/**
 * Handle the skill routes: `GET /v1/me/skills` (built-ins with the caller's overrides applied,
 * then custom skills), `POST /v1/me/skills` (add a custom skill keyed by its name; 409 when the
 * name is taken or at the limit), `PUT /v1/me/skills/:key` (override a built-in or edit a custom
 * one), `DELETE /v1/me/skills/:key` (reset a built-in, idempotent; remove a custom one),
 * `POST /v1/me/skills:reset` (reset every built-in; custom ones stay), `GET /v1/agents/:id/skills`
 * (every skill with whether it is enabled for the agent, who decided that (`source`) and the
 * requirements missing from the agent's grants (`missing`); runtime availability gates are not
 * reflected) and `PUT /v1/agents/:id/skills/:key` (`{enabled}`: switch it on or off for that
 * agent; a value equal to the user's default removes the agent's setting (`source` 'default'),
 * any other is stored as the user's (`source` 'user'); the answer carries no `missing`, only
 * `GET /v1/agents/:id/skills` does). Only the agent's owner is served. While NATIVE_DEVELOPMENT is
 * off, a development-workflow or engineering pattern key is left out of every list and answers 404
 * `unknown_skill`, and `:reset` leaves its override in place.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when no skill route matches.
 */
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

/**
 * Whether a request is a `/v1/me` settings route (agent templates, tool defaults), a skill route
 * or a skill default route.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isUserSettingsRoute(method: string | undefined, path: string): boolean {
  return (
    isMeRoute(method, path) || isSkillsRoute(method, path) || isSkillDefaultsRoute(method, path)
  );
}

/**
 * The `/v1/me` settings routes, then the skill routes, then the skill default routes.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when none matches.
 */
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
