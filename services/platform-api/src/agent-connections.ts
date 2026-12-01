import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { AGENT_TOOLS_MAX_TOOLS, PutAgentConnectionRequest } from '@magnet/api-contract';
import type { AgentToolGrant, PutAgentConnectionResponse } from '@magnet/api-contract';
import type {
  AgentAdmin,
  Agents,
  McpServerSummary,
  ToolAdmin,
  ToolConnection,
} from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import { failRegistry } from './agent-model.js';
import { actionsWithinLimit, specTools } from './agent-tools.js';
import { sendUpstreamError } from './upstream-errors.js';

/** Path of the agent connection grant (PUT); captures: agent id, connection id. */
export const AGENT_CONNECTION_PATH = /^\/v1\/agents\/([^/]+)\/connections\/([^/]+)$/;

/** Dependencies of the agent connection route. */
export interface AgentConnectionsDeps {
  /** Registry Agents client, used to confirm the caller owns the agent. */
  agents: Client<typeof Agents>;
  /** Registry AgentAdmin client; absent without REGISTRY_MTLS_URL (route answers 503). */
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
  /** Tool registry client; absent when TOOL_REGISTRY_URL is unset (route answers 503). */
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_TOO_LARGE = 413;
const HTTP_UNPROCESSABLE = 422;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 1024;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const READ_RISK = 'read';
const TOOL_APPROVED = 'approved';
const LINT_PASSED = 'passed';

type Admin = Client<typeof AgentAdmin>;
type Tools = Client<typeof ToolAdmin>;

interface Call {
  deps: AgentConnectionsDeps;
  admin: Admin;
  tools: Tools;
  userId: string;
  agentId: string;
  connId: string;
  write: boolean;
  res: ServerResponse;
}

/** An app's connections and the tool ids of the servers bound to them. */
interface App {
  conn: ToolConnection;
  /** Tool grants the connection offers for this request. */
  grants: AgentToolGrant[];
  /** Every tool id of every same-app connection's server, by connection id. */
  toolIdsByConn: Map<string, Set<string>>;
}

/**
 * Whether a request is the agent connection grant route.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isAgentConnectionsRoute(method: string | undefined, path: string): boolean {
  return method === 'PUT' && AGENT_CONNECTION_PATH.test(path);
}

async function parseBody(req: IncomingMessage, res: ServerResponse): Promise<boolean | undefined> {
  let raw: unknown;
  try {
    raw = await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
      return undefined;
    }
  }
  const parsed = PutAgentConnectionRequest.safeParse(raw);
  if (parsed.success) return parsed.data.write ?? false;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'invalid fields: write');
  return undefined;
}

function notFound(res: ServerResponse): void {
  sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
}

/** Whether the caller owns the agent; answers 404 or the upstream failure otherwise. */
async function ownAgent(c: Call): Promise<boolean> {
  try {
    await c.deps.agents.getAgent({ userId: c.userId, agentId: c.agentId });
    return true;
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) notFound(c.res);
    else sendUpstreamError(c.res, err, 'registry_unavailable');
    return false;
  }
}

/** The actions of a tool this grant may include: read ones, or all of them with `write`. */
function actionsFor(riskClasses: Record<string, string>, write: boolean): string[] {
  return Object.entries(riskClasses)
    .filter(([, risk]) => write || risk === READ_RISK)
    .map(([action]) => action);
}

async function toGrant(c: Call, t: { toolId: string; version: number }) {
  const v = await c.tools.getTool({ userId: c.userId, toolId: t.toolId, version: t.version });
  if (v.status !== TOOL_APPROVED || v.lintStatus !== LINT_PASSED) return undefined;
  const actions = actionsFor(v.riskClasses, c.write);
  return actions.length === 0 ? undefined : { tool_id: t.toolId, version: t.version, actions };
}

/** Every tool id of every bound connection to `conn`'s host, by connection id. */
function toolIdsByHost(
  conn: ToolConnection,
  connections: ToolConnection[],
  servers: McpServerSummary[],
): Map<string, Set<string>> {
  const toolIdsByConn = new Map<string, Set<string>>();
  for (const x of connections.filter((y) => y.host === conn.host && y.mcpServerId !== '')) {
    const tools = servers.find((s) => s.id === x.mcpServerId)?.tools ?? [];
    toolIdsByConn.set(x.id, new Set(tools.map((t) => t.toolId)));
  }
  return toolIdsByConn;
}

/** The connection, the grants of its server and the tool ids of every same-host connection. */
async function loadApp(c: Call): Promise<App | undefined> {
  const [conns, srvs] = await Promise.allSettled([
    c.tools.listConnections({ userId: c.userId }),
    c.tools.listMcpServers({ userId: c.userId }),
  ]);
  // The lists are read together; failures keep the serial order (connections, 404, servers).
  if (conns.status === 'rejected') throw conns.reason;
  const { connections } = conns.value;
  const conn = connections.find((x) => x.id === c.connId);
  if (conn === undefined) {
    notFound(c.res);
    return undefined;
  }
  if (srvs.status === 'rejected') throw srvs.reason;
  const { servers } = srvs.value;
  const server = servers.find((s) => s.id === conn.mcpServerId);
  if (conn.mcpServerId === '' || server === undefined) {
    const message = 'the connection has no connected server';
    sendError(c.res, HTTP_UNPROCESSABLE, 'connection_unbound', message);
    return undefined;
  }
  const toolIdsByConn = toolIdsByHost(conn, connections, servers);
  const grants = await Promise.all(server.tools.map((t) => toGrant(c, t)));
  return { conn, toolIdsByConn, grants: grants.filter((g) => g !== undefined) };
}

/** The agent's current grants (version and tool entries) from its active definition. */
async function currentGrants(c: Call) {
  const def = await c.admin.getDefinition({ ...idsOf(c), version: 0 });
  const spec = specTools.parse(JSON.parse(new TextDecoder().decode(def.specJson)));
  return { version: def.version, tools: spec.tools };
}

/** Ids of the other same-app connections that had a tool granted in `current`. */
function replacedIds(c: Call, app: App, current: { tool_id: string }[]): string[] {
  return [...app.toolIdsByConn]
    .filter(([id, ids]) => id !== c.connId && current.some((t) => ids.has(t.tool_id)))
    .map(([id]) => id);
}

/** Save the allowlist: current grants minus the app's old tools, plus the new grants. */
async function save(c: Call, app: App): Promise<void> {
  const cur = await currentGrants(c);
  const appTools = new Set([...app.toolIdsByConn.values()].flatMap((s) => [...s]));
  const next = [...cur.tools.filter((t) => !appTools.has(t.tool_id)), ...app.grants];
  if (next.length > AGENT_TOOLS_MAX_TOOLS) {
    const message = `an agent can be granted at most ${AGENT_TOOLS_MAX_TOOLS} tools`;
    return sendError(c.res, HTTP_UNPROCESSABLE, 'too_many_tools', message);
  }
  if (!actionsWithinLimit(next, cur.tools, c.res)) return;
  const tools = next.map((t) => ({ toolId: t.tool_id, version: t.version, actions: t.actions }));
  const set = { ...idsOf(c), tools, expectedVersion: cur.version, acknowledge: false };
  const r = await c.admin.setAgentTools(set);
  const out: PutAgentConnectionResponse = {
    ...{ agent_id: c.agentId, connection_id: c.connId, write: c.write, tools: app.grants },
    version: r.definition?.version ?? cur.version,
    replaced_connection_ids: replacedIds(c, app, cur.tools),
  };
  sendJson(c.res, HTTP_OK, out);
}

const idsOf = (c: Call) => ({ userId: c.userId, agentId: c.agentId });

async function put(c: Call): Promise<void> {
  if (!(await ownAgent(c))) return;
  try {
    const app = await loadApp(c);
    if (app !== undefined) await save(c, app);
  } catch (err) {
    await failRegistry({ deps: c.deps, userId: c.userId, agentId: c.agentId, res: c.res }, err);
  }
}

/**
 * Handle `PUT /v1/agents/:id/connections/:connId`: grant the agent the tools of the connection's
 * MCP server. Body `{write?: boolean}` (strict; the body is required, `{}` is read-only): the
 * read tools (risk class `read`) are granted by default, the write tools (every other class,
 * including spend) only with `write: true`. An agent holds one connection per app (the
 * connection's host): the tools of any other connection to the same host are removed from its
 * allowlist and listed in `replaced_connection_ids`, and repeating the call replaces the earlier
 * grant (so dropping `write` takes the write tools back). Other tools are kept. Each action is
 * granted at the registry's default level; levels are changed with the tool permissions route.
 * 404 for an agent or connection that is not the caller's, 422 `connection_unbound` (no server) or
 * `too_many_tools`, 409 `version_conflict`, 400 bad id or body or `too_many_actions` (over the
 * action limit and larger than the current allowlist), 503 when a registry is not
 * configured.
 * @param deps - registry clients.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when the request is not this route.
 */
export function dispatchAgentConnections(
  deps: AgentConnectionsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isAgentConnectionsRoute(req.method, path)) return null;
  const { agentAdmin: admin, toolAdmin: tools } = deps;
  if (admin === undefined || tools === undefined) {
    sendError(res, HTTP_UNAVAILABLE, 'tool_admin_unavailable', 'tool admin unavailable');
    return Promise.resolve();
  }
  const [, agentId = '', connId = ''] = AGENT_CONNECTION_PATH.exec(path) ?? [];
  if (!ULID.test(agentId) || !ULID.test(connId)) {
    sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent or connection id');
    return Promise.resolve();
  }
  return handle({ deps, admin, tools, userId, agentId, connId, write: false, res }, req);
}

async function handle(c: Call, req: IncomingMessage): Promise<void> {
  const write = await parseBody(req, c.res);
  if (write !== undefined) await put({ ...c, write });
}
