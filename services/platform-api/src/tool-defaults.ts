import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  AGENT_TOOL_ACTIONS_MAX,
  DEFAULT_AGENT_TOOLS,
  FIRST_PARTY_TOOL_SEEDS,
} from '@magnet/api-contract';
import type { AgentToolGrant, FirstPartyToolSeed } from '@magnet/api-contract';
import { isSetupOnlyTool } from '@magnet/api-contract/setups';
import { PutToolDefault, TOOL_DISPLAY_NAMES, ToolRisk } from '@magnet/api-contract/tool-catalog';
import type { ToolCatalogAction, ToolCatalogEntry } from '@magnet/api-contract/tool-catalog';
import { withUserContext } from '@magnet/db';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { totalPastLimit } from './agent-tools.js';
import { dispatchSystemGuidance } from './system-guidance.js';

/** Path of the tool list (GET). */
export const TOOL_DEFAULTS_PATH = '/v1/me/tools';

/** Path of one tool's default (PUT, DELETE); capture 1 is the tool id. */
export const TOOL_DEFAULT_PATH = /^\/v1\/me\/tools\/([^/]+)$/;

/** Dependencies of the tool default routes. */
export interface ToolDefaultsDeps {
  pool: pg.Pool;
}

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
/** Version of the first-party tool rows a default grant points at. */
const FIRST_TOOL_VERSION = 1;
/** Largest request body: a JSON object with one boolean. */
const MAX_BODY_BYTES = 1024;

const OVERRIDES_SQL = `SELECT tool_id, include_in_new_agents FROM runtime.user_tool_defaults
  WHERE user_id = current_setting('app.user_id', true)`;
const UPSERT_SQL = `INSERT INTO runtime.user_tool_defaults (user_id, tool_id, include_in_new_agents)
  VALUES (current_setting('app.user_id', true), $1, $2)
  ON CONFLICT (user_id, tool_id)
  DO UPDATE SET include_in_new_agents = excluded.include_in_new_agents, updated_at = now()`;
const DELETE_SQL = `DELETE FROM runtime.user_tool_defaults
  WHERE user_id = current_setting('app.user_id', true) AND tool_id = $1`;

/**
 * The first-party tools a user may choose for new agents: every seed except the setup-only ones,
 * which an agent gets only from a setup or a hand-made grant.
 */
const NEW_AGENT_SEEDS = FIRST_PARTY_TOOL_SEEDS.filter((s) => !isSetupOnlyTool(s.id));

/** A user's include choices, keyed by tool id; tools the user never chose are absent. */
export type ToolOverrides = ReadonlyMap<string, boolean>;

/**
 * Whether a request is one of the tool default routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isToolDefaultsRoute(method: string | undefined, path: string): boolean {
  if (path === TOOL_DEFAULTS_PATH) return method === 'GET';
  return (method === 'PUT' || method === 'DELETE') && TOOL_DEFAULT_PATH.test(path);
}

/** Whether DEFAULT_AGENT_TOOLS grants the tool. */
function inDefaults(toolId: string): boolean {
  return DEFAULT_AGENT_TOOLS.some((t) => t.tool_id === toolId);
}

/** The tool's actions with their seed descriptions and risk classes. */
function seedActions(seed: FirstPartyToolSeed): ToolCatalogAction[] {
  const actions = (seed.schema['actions'] ?? {}) as Record<string, { description?: string }>;
  return Object.entries(actions).map(([name, action]) => ({
    name,
    description: action.description ?? '',
    risk: ToolRisk.parse(seed.riskClasses[name]),
  }));
}

/** One tool as the API reports it, given the user's override (if any). */
function toEntry(seed: FirstPartyToolSeed, override: boolean | undefined): ToolCatalogEntry {
  const isDefault = inDefaults(seed.id);
  return {
    id: seed.id,
    name: seed.name,
    displayName: TOOL_DISPLAY_NAMES[seed.id],
    description: seed.description,
    actions: seedActions(seed),
    includeInNewAgents: override ?? isDefault,
    default: isDefault,
  };
}

/** Read the caller's include choices; the client must run under the user's RLS context. */
async function readOverrides(client: pg.PoolClient): Promise<Map<string, boolean>> {
  const res = await client.query<{ tool_id: string; include_in_new_agents: boolean }>(
    OVERRIDES_SQL,
  );
  return new Map(res.rows.map((r) => [r.tool_id, r.include_in_new_agents]));
}

/**
 * The tool grants a new agent of the user starts with: DEFAULT_AGENT_TOOLS minus the tools the
 * user excluded, then the tools the user enabled that the defaults lack (all their seed actions).
 * A setup-only tool is never added, whatever the overrides say. With no overrides this equals
 * DEFAULT_AGENT_TOOLS.
 * @param overrides - the user's include choices.
 * @param defaults - the built-in grants (a parameter for tests).
 */
export function effectiveToolGrants(
  overrides: ToolOverrides,
  defaults: readonly AgentToolGrant[] = DEFAULT_AGENT_TOOLS,
): AgentToolGrant[] {
  const kept = defaults.filter((t) => overrides.get(t.tool_id) !== false);
  const extras = NEW_AGENT_SEEDS.filter(
    (s) => overrides.get(s.id) === true && !defaults.some((t) => t.tool_id === s.id),
  ).map((s) => ({
    tool_id: s.id,
    version: FIRST_TOOL_VERSION,
    actions: seedActions(s).map((a) => a.name),
  }));
  return [...kept, ...extras].map((t) => ({ ...t, actions: [...t.actions] }));
}

/**
 * The grants a new agent of the user starts with, read on a client the caller already holds (for
 * example inside its own transaction), so no second pool connection is taken.
 * @param client - a client running under the user's RLS context (`app.user_id` set).
 * @throws when the preferences cannot be read; the user's choices are never silently dropped.
 */
export async function clientToolGrants(client: pg.PoolClient): Promise<AgentToolGrant[]> {
  return effectiveToolGrants(await readOverrides(client));
}

/**
 * The grants a new agent of `userId` starts with: the built-in defaults with the user's
 * preferences applied. Takes its own pool connection; inside a transaction use
 * {@link clientToolGrants} on that transaction's client instead.
 * @param pool - connection pool.
 * @param userId - tenant ULID.
 * @throws when the preferences cannot be read; the user's choices are never silently dropped.
 */
export function userToolGrants(pool: pg.Pool, userId: string): Promise<AgentToolGrant[]> {
  return withUserContext(pool, userId, clientToolGrants);
}

async function listTools(deps: ToolDefaultsDeps, userId: string, res: ServerResponse) {
  const overrides = await withUserContext(deps.pool, userId, readOverrides);
  const tools = NEW_AGENT_SEEDS.map((s) => toEntry(s, overrides.get(s.id)));
  sendJson(res, HTTP_OK, { tools });
}

/** The validated PUT body, or undefined after answering 400 / 413. */
async function parseBody(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<PutToolDefault | undefined> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  const parsed = PutToolDefault.safeParse(raw);
  if (parsed.success) return parsed.data;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'includeInNewAgents must be a boolean');
  return undefined;
}

function unknownTool(res: ServerResponse): void {
  sendError(res, HTTP_NOT_FOUND, 'unknown_tool', 'unknown tool');
}

/**
 * Store one include choice, unless the resulting starting tools would be over the action limit
 * and larger than before; then nothing is written and their action total is returned.
 */
async function storeChoice(
  client: pg.PoolClient,
  toolId: string,
  include: boolean,
): Promise<number | undefined> {
  const before = await readOverrides(client);
  const after = new Map(before).set(toolId, include);
  const total = totalPastLimit(effectiveToolGrants(after), effectiveToolGrants(before));
  if (total === undefined) await client.query(UPSERT_SQL, [toolId, include]);
  return total;
}

async function putTool(
  deps: ToolDefaultsDeps,
  userId: string,
  seed: FirstPartyToolSeed,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await parseBody(req, res);
  if (body === undefined) return;
  const { includeInNewAgents } = body;
  const total = await withUserContext(deps.pool, userId, (c) =>
    storeChoice(c, seed.id, includeInNewAgents),
  );
  if (total !== undefined) {
    const limit = `new agents can start with at most ${AGENT_TOOL_ACTIONS_MAX} tool actions`;
    const message = `${limit}; this change would give them ${total}`;
    return sendError(res, HTTP_BAD_REQUEST, 'too_many_actions', message);
  }
  sendJson(res, HTTP_OK, toEntry(seed, includeInNewAgents));
}

async function deleteTool(
  deps: ToolDefaultsDeps,
  userId: string,
  toolId: string,
  res: ServerResponse,
): Promise<void> {
  await withUserContext(deps.pool, userId, (c) => c.query(DELETE_SQL, [toolId]));
  res.writeHead(HTTP_NO_CONTENT).end();
}

/**
 * Handle `GET /v1/me/tools` (every first-party tool but the setup-only ones, with the caller's
 * include choice),
 * `PUT /v1/me/tools/:id` (store the choice for new agents; 400 `too_many_actions` when it would
 * raise their starting tools over the action limit) and `DELETE /v1/me/tools/:id` (reset
 * it to the default; idempotent). Rows are per user under row-level security.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when no tool default route matches.
 */
export function dispatchToolDefaults(
  deps: ToolDefaultsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isToolDefaultsRoute(req.method, path)) return null;
  if (path === TOOL_DEFAULTS_PATH) return listTools(deps, userId, res);
  const id = TOOL_DEFAULT_PATH.exec(path)?.[1] ?? '';
  const seed = NEW_AGENT_SEEDS.find((s) => s.id === id);
  if (seed === undefined) {
    unknownTool(res);
    return Promise.resolve();
  }
  if (req.method === 'PUT') return putTool(deps, userId, seed, req, res);
  return deleteTool(deps, userId, seed.id, res);
}

/**
 * The `/v1/me` settings routes: system guidance, then first-party tool defaults.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when neither matches.
 */
export function dispatchMeSettings(
  deps: ToolDefaultsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  return (
    dispatchSystemGuidance(deps, userId, req, path, res) ??
    dispatchToolDefaults(deps, userId, req, path, res)
  );
}
