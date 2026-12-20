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

export const TOOL_DEFAULTS_PATH = '/v1/me/tools';

export const TOOL_DEFAULT_PATH = /^\/v1\/me\/tools\/([^/]+)$/;

export interface ToolDefaultsDeps {
  pool: pg.Pool;
}

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const FIRST_TOOL_VERSION = 1;
const MAX_BODY_BYTES = 1024;

const OVERRIDES_SQL = `SELECT tool_id, include_in_new_agents FROM runtime.user_tool_defaults
  WHERE user_id = current_setting('app.user_id', true)`;
const UPSERT_SQL = `INSERT INTO runtime.user_tool_defaults (user_id, tool_id, include_in_new_agents)
  VALUES (current_setting('app.user_id', true), $1, $2)
  ON CONFLICT (user_id, tool_id)
  DO UPDATE SET include_in_new_agents = excluded.include_in_new_agents, updated_at = now()`;
const DELETE_SQL = `DELETE FROM runtime.user_tool_defaults
  WHERE user_id = current_setting('app.user_id', true) AND tool_id = $1`;

const NEW_AGENT_SEEDS = FIRST_PARTY_TOOL_SEEDS.filter((s) => !isSetupOnlyTool(s.id));

export type ToolOverrides = ReadonlyMap<string, boolean>;

export function isToolDefaultsRoute(method: string | undefined, path: string): boolean {
  if (path === TOOL_DEFAULTS_PATH) return method === 'GET';
  return (method === 'PUT' || method === 'DELETE') && TOOL_DEFAULT_PATH.test(path);
}

function inDefaults(toolId: string): boolean {
  return DEFAULT_AGENT_TOOLS.some((t) => t.tool_id === toolId);
}

function seedActions(seed: FirstPartyToolSeed): ToolCatalogAction[] {
  const actions = (seed.schema['actions'] ?? {}) as Record<string, { description?: string }>;
  return Object.entries(actions).map(([name, action]) => ({
    name,
    description: action.description ?? '',
    risk: ToolRisk.parse(seed.riskClasses[name]),
  }));
}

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

async function readOverrides(client: pg.PoolClient): Promise<Map<string, boolean>> {
  const res = await client.query<{ tool_id: string; include_in_new_agents: boolean }>(
    OVERRIDES_SQL,
  );
  return new Map(res.rows.map((r) => [r.tool_id, r.include_in_new_agents]));
}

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

export async function clientToolGrants(client: pg.PoolClient): Promise<AgentToolGrant[]> {
  return effectiveToolGrants(await readOverrides(client));
}

export function userToolGrants(pool: pg.Pool, userId: string): Promise<AgentToolGrant[]> {
  return withUserContext(pool, userId, clientToolGrants);
}

async function listTools(deps: ToolDefaultsDeps, userId: string, res: ServerResponse) {
  const overrides = await withUserContext(deps.pool, userId, readOverrides);
  const tools = NEW_AGENT_SEEDS.map((s) => toEntry(s, overrides.get(s.id)));
  sendJson(res, HTTP_OK, { tools });
}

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
