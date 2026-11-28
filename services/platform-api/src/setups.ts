import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentToolGrant } from '@magnet/api-contract';
import {
  CustomSetupKey,
  SETUP_DESCRIPTION_MAX,
  SETUP_SKILLS_MAX,
  SETUP_TITLE_MAX,
  SETUP_TOOLS_MAX,
  SaveSetupBody,
} from '@magnet/api-contract/setups';
import type { SetupItem, SetupList } from '@magnet/api-contract/setups';
import { skillSettingRows, withUserContext } from '@magnet/db';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import {
  dispatchAgentSetup,
  isAgentSetupRoute,
  listedSetups,
  ownedAgent,
  unavailable,
  unknownSetup,
} from './agent-setup.js';
import { addSetup } from './setup-apply.js';
import { readActiveSetup } from './setup-skill-rows.js';
import type { SetupDeps } from './setup-skill-rows.js';
import { createSetup, deleteSetup, readSetups } from './setups-store.js';
import type { ResolvedSetup } from './setups-store.js';
import { visibleSkillKeys } from './skill-defaults.js';
import { clientToolGrants } from './tool-defaults.js';
import { sendUpstreamError } from './upstream-errors.js';
import { parseBody } from './validation.js';

/** Path of the setup list (GET) and of saving a setup from an agent (POST). */
export const SETUPS_PATH = '/v1/me/setups';
/** Path of one saved setup (DELETE); capture 1 is the setup key. */
export const SETUP_PATH = /^\/v1\/me\/setups\/([^/]+)$/;

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
/** Longest JSON encoding of one character: a six-byte `\uXXXX` escape. */
const UTF8_MAX_BYTES = 6;
/** Room for the JSON braces, the keys and the agent id. */
const ENVELOPE_BYTES = 256;
/** Bytes of a JSON body holding the longest texts. */
const MAX_BODY_BYTES = (SETUP_TITLE_MAX + SETUP_DESCRIPTION_MAX) * UTF8_MAX_BYTES + ENVELOPE_BYTES;

/** One request to a `/v1/me/setups` route. */
interface Ctx {
  deps: SetupDeps;
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

/**
 * Whether a request is one of the setup routes (`/v1/me/setups...` or `/v1/agents/:id/setup...`).
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isSetupsRoute(method: string | undefined, path: string): boolean {
  if (path === SETUPS_PATH) return method === 'GET' || method === 'POST';
  return (method === 'DELETE' && SETUP_PATH.test(path)) || isAgentSetupRoute(method, path);
}

/** One setup as the API lists it, given the caller's new-agent tool defaults. */
function toItem(deps: SetupDeps, setup: ResolvedSetup, defaults: AgentToolGrant[]): SetupItem {
  const tools = setup.tools === 'user-defaults' ? defaults : [...setup.tools];
  return {
    key: setup.key,
    builtin: setup.builtin,
    title: setup.title,
    description: setup.description,
    tools,
    skills: visibleSkillKeys(deps, setup.skills),
    subAgents: setup.subAgents,
    adds: addSetup(defaults, tools).added,
  };
}

async function listSetups(c: Ctx): Promise<void> {
  const builtins = listedSetups(c.deps).map((s) => {
    return { ...s, builtin: true, subAgents: s.settings.subAgents };
  });
  const body: SetupList = await withUserContext(c.deps.pool, c.userId, async (client) => {
    const defaults = await clientToolGrants(client);
    const saved = (await readSetups(client)).map((s) => ({ ...s, builtin: false }));
    return { setups: [...builtins, ...saved].map((s) => toItem(c.deps, s, defaults)) };
  });
  sendJson(c.res, HTTP_OK, body);
}

/** The agent's current tools and whether it may spawn sub-agents, or undefined after answering. */
async function agentSnapshot(
  c: Ctx,
  agentId: string,
): Promise<{ tools: AgentToolGrant[]; subAgents: boolean } | undefined> {
  const { agentAdmin } = c.deps;
  if (agentAdmin === undefined) return void unavailable(c.res, 'agent_admin_unavailable');
  const agent = await ownedAgent(c.deps, c.userId, agentId, c.res);
  if (agent === undefined) return undefined;
  try {
    const { tools } = await readActiveSetup(agentAdmin, c.userId, agentId);
    return { tools, subAgents: !agent.spawnDisabled };
  } catch (err) {
    return void sendUpstreamError(c.res, err, 'registry_unavailable');
  }
}

/** Why a snapshot does not fit in a setup (the limit it passes), or undefined when it fits. */
function oversize(tools: number, skills: number): string | undefined {
  if (tools > SETUP_TOOLS_MAX) {
    return `a setup can hold at most ${SETUP_TOOLS_MAX} tools; the agent has ${tools}`;
  }
  if (skills > SETUP_SKILLS_MAX) {
    return `a setup can hold at most ${SETUP_SKILLS_MAX} skills; the agent has ${skills} enabled`;
  }
  return undefined;
}

async function saveSetup(c: Ctx): Promise<void> {
  const raw = await readJsonOr413(c.req, c.res, MAX_BODY_BYTES);
  if (raw === null) return;
  const body = parseBody(SaveSetupBody, raw, c.res);
  if (body === undefined) return;
  const { title, description, fromAgent } = body;
  const snapshot = await agentSnapshot(c, fromAgent);
  if (snapshot === undefined) return;
  const item = await withUserContext(c.deps.pool, c.userId, async (client) => {
    const rows = await skillSettingRows(client, c.userId, fromAgent);
    const keys = rows.filter((r) => r.agentId !== null && r.enabled).map((r) => r.key);
    const skills = visibleSkillKeys(c.deps, keys);
    const tooLarge = oversize(snapshot.tools.length, skills.length);
    if (tooLarge !== undefined) return tooLarge;
    const made = await createSetup(client, c.userId, { title, description, ...snapshot, skills });
    if (made === null) return null;
    return toItem(c.deps, { ...made, builtin: false }, await clientToolGrants(client));
  });
  if (item === null) return sendError(c.res, HTTP_CONFLICT, 'setup_limit', 'too many saved setups');
  if (typeof item === 'string') {
    return sendError(c.res, HTTP_UNPROCESSABLE, 'setup_too_large', item);
  }
  sendJson(c.res, HTTP_CREATED, item);
}

async function removeSetup(c: Ctx, key: string): Promise<void> {
  if (!CustomSetupKey.safeParse(key).success) return unknownSetup(c.res);
  const deleted = await withUserContext(c.deps.pool, c.userId, (client) =>
    deleteSetup(client, key),
  );
  if (!deleted) return unknownSetup(c.res);
  c.res.writeHead(HTTP_NO_CONTENT).end();
}

/**
 * Handle the setup routes. `GET /v1/me/setups` lists the built-in setups (one listed 'flag' only
 * while NATIVE_DEVELOPMENT is on) and then the caller's saved setups, oldest first; General's
 * tools are the caller's new-agent defaults and each item's `adds` is what it adds over them.
 * No answer names a hidden skill key. `POST /v1/me/setups` saves a setup from an agent of the
 * caller: its current tools, its enabled agent-level skills and whether it may spawn sub-agents.
 * A save omits hidden skill keys from its count and its stored list; a setup keeps the hidden
 * keys it stored before. The save answers 404 `not_found` for an unknown or
 * another user's agent, 409 `setup_limit` at the limit, 422 `setup_too_large` when the agent has
 * more than SETUP_TOOLS_MAX tools or SETUP_SKILLS_MAX enabled skills, 503 when the registry admin
 * is not configured. `DELETE /v1/me/setups/:key` removes a saved setup (404 `unknown_setup` for a
 * missing or built-in key); agents that applied it keep their recorded setup. The agent routes
 * are those of {@link dispatchAgentSetup}.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path, without the query.
 * @param res - response.
 * @returns the handler promise, or null when no setup route matches.
 */
export function dispatchSetups(
  deps: SetupDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isSetupsRoute(req.method, path)) return null;
  const c = { deps, userId, req, res };
  if (path === SETUPS_PATH) return req.method === 'GET' ? listSetups(c) : saveSetup(c);
  const key = SETUP_PATH.exec(path)?.[1];
  if (key === undefined) return dispatchAgentSetup(deps, userId, req, path, res);
  return removeSetup(c, key);
}
