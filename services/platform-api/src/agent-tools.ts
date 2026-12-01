import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  AGENT_TOOL_ACTIONS_MAX,
  countAgentToolActions,
  PutAgentToolsRequest,
} from '@magnet/api-contract';
import type {
  AgentToolEntry,
  AgentToolGrant,
  GetAgentToolsResponse,
  PutAgentToolsResponse,
} from '@magnet/api-contract';
import { isSetupOnlyTool } from '@magnet/api-contract/setups';
import { WRITE_RISKS } from '@magnet/api-contract/tool-catalog';
import type { AgentAdmin, Agents, ToolAdmin } from '@magnet/guard-proto';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { z } from 'zod';
import { failRegistry } from './agent-model.js';
import { CONN_HANDLE_PREFIX } from './connector-shared.js';
import { flaggedToolsAllowed } from './flagged-tools.js';
import { sendUpstreamError } from './upstream-errors.js';
import { parseBody } from './validation.js';

/** Path of the agent tools endpoint (GET, PUT); capture 1 is the agent id. */
export const AGENT_TOOLS_PATH = /^\/v1\/agents\/([^/]+)\/tools$/;

/** Dependencies of the agent tools endpoints. */
export interface AgentToolsDeps {
  /** Registry Agents client, used to confirm the caller owns the agent. */
  agents: Client<typeof Agents>;
  /** Registry AgentAdmin client; absent without REGISTRY_MTLS_URL (routes answer 503). */
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
  /** Tool registry client; absent when TOOL_REGISTRY_URL is unset (routes answer 503). */
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
  /**
   * NATIVE_DEVELOPMENT: the native development features - the Developer and QA setups, the dev
   * skills, and new grants of the plan tool; off by default.
   */
  nativeDevelopment?: boolean | undefined;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_UNPROCESSABLE = 422;
const HTTP_UNAVAILABLE = 503;
/** Room for 20 grants of 20 long action names, plus the other keys. */
const MAX_BODY_BYTES = 65_536;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const TOOL_APPROVED = 'approved';
const LINT_PASSED = 'passed';
const TOOL_REVOKED = 'revoked';
/** Tool kinds that cannot be granted to an agent yet. */
const UNSUPPORTED_KINDS: ReadonlySet<string> = new Set(['code']);

/**
 * Integer check that, like zod 3's .int(), accepts integers above Number.MAX_SAFE_INTEGER
 * (zod 4's .int() rejects them); stored specs may hold such versions.
 */
const anyInteger = (n: number): boolean => Number.isInteger(n);
const INTEGER_MESSAGE = 'Expected integer, received float';

/** The `tools` of a stored definition spec; entries that do not parse are dropped. */
export const specTools = z.object({
  tools: z
    .array(
      z.object({
        tool_id: z.string(),
        version: z.number().refine(anyInteger, INTEGER_MESSAGE),
        actions: z.array(z.string()).default([]),
      }),
    )
    .default([]),
});

/**
 * Whether a request is one of the agent tools routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isAgentToolsRoute(method: string | undefined, path: string): boolean {
  return AGENT_TOOLS_PATH.test(path) && (method === 'GET' || method === 'PUT');
}

function unavailable(res: ServerResponse, code: string): void {
  sendError(res, HTTP_UNAVAILABLE, code, code.replace(/_/g, ' '));
}

async function ownAgent(
  deps: AgentToolsDeps,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<boolean> {
  try {
    await deps.agents.getAgent({ userId, agentId });
    return true;
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) {
      sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
    } else {
      sendUpstreamError(res, err, 'registry_unavailable');
    }
    return false;
  }
}

/** Why a grant cannot be saved: the 422 code and message. */
export interface GrantProblem {
  code:
    | 'unknown_tool'
    | 'tool_not_approved'
    | 'tool_kind_unsupported'
    | 'unknown_action'
    | 'connection_write_not_enabled';
  message: string;
}

async function checkGrant(
  tools: Client<typeof ToolAdmin>,
  userId: string,
  grant: AgentToolGrant,
): Promise<GrantProblem | undefined> {
  const { tool_id: toolId, version } = grant;
  let tool;
  try {
    tool = await tools.getTool({ userId, toolId, version });
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) {
      return { code: 'unknown_tool', message: `unknown tool ${toolId} version ${version}` };
    }
    throw err;
  }
  const problem = checkUsable(tool, grant);
  if (problem !== undefined) return problem;
  const writes = grant.actions.some((a) => WRITE_RISKS.has(tool.riskClasses[a] ?? ''));
  return writes ? checkWriteEnabled(tools, userId, toolId) : undefined;
}

/** Refuse a write grant on a listed connection until the user enables write; custom servers pass. */
async function checkWriteEnabled(
  tools: Client<typeof ToolAdmin>,
  userId: string,
  toolId: string,
): Promise<GrantProblem | undefined> {
  const { servers } = await tools.listMcpServers({ userId });
  const server = servers.find((s) => s.listedId !== '' && s.tools.some((t) => t.toolId === toolId));
  if (server === undefined) return undefined;
  const connId = server.credentialHandle.slice(CONN_HANDLE_PREFIX.length);
  const { connections } = await tools.listConnections({ userId });
  const conn = connections.find((c) => c.id === connId);
  if (server.credentialHandle.startsWith(CONN_HANDLE_PREFIX) && conn?.writeEnabled === true) {
    return undefined;
  }
  const message = `write is not enabled on the connection of tool ${toolId}`;
  return { code: 'connection_write_not_enabled', message };
}

function checkUsable(
  tool: { kind: string; status: string; lintStatus: string; riskClasses: Record<string, string> },
  grant: AgentToolGrant,
): GrantProblem | undefined {
  const { tool_id: toolId, version, actions } = grant;
  if (tool.status !== TOOL_APPROVED || tool.lintStatus !== LINT_PASSED) {
    const message = `tool ${toolId} version ${version} is not approved`;
    return { code: 'tool_not_approved', message };
  }
  if (UNSUPPORTED_KINDS.has(tool.kind)) {
    const message = `tool ${toolId} version ${version} is kind ${tool.kind}, which cannot be granted`;
    return { code: 'tool_kind_unsupported', message };
  }
  const missing = actions.find((a) => !Object.hasOwn(tool.riskClasses, a));
  if (missing === undefined) return undefined;
  return { code: 'unknown_action', message: `tool ${toolId} has no action ${missing}` };
}

/**
 * Validate every grant against the tool registry; answers the first problem (in order) as 422
 * with its {@link GrantProblem} code, and a failed registry call as `tool_registry_unavailable`.
 * @param tools - tool registry client.
 * @param userId - authenticated caller.
 * @param grants - the grants to validate.
 * @param res - response; receives the answer when a grant is not valid.
 * @returns true when every grant is valid; false after answering.
 */
export async function grantsValid(
  tools: Client<typeof ToolAdmin>,
  userId: string,
  grants: AgentToolGrant[],
  res: ServerResponse,
): Promise<boolean> {
  try {
    const problems = await Promise.all(grants.map((g) => checkGrant(tools, userId, g)));
    const problem = problems.find((p) => p !== undefined);
    if (problem === undefined) return true;
    sendError(res, HTTP_UNPROCESSABLE, problem.code, problem.message);
  } catch (err) {
    sendUpstreamError(res, err, 'tool_registry_unavailable');
  }
  return false;
}

type Grants = AgentToolGrant[];

/** `next`'s action total when it is over {@link AGENT_TOOL_ACTIONS_MAX} and above `current`'s. */
export function totalPastLimit(next: Grants, current: Grants): number | undefined {
  const total = countAgentToolActions(next);
  const floor = Math.max(AGENT_TOOL_ACTIONS_MAX, countAgentToolActions(current));
  return total > floor ? total : undefined;
}

/** Whether `next` may replace `current` ({@link totalPastLimit}); else answers 400 `too_many_actions`. */
export function actionsWithinLimit(next: Grants, current: Grants, res: ServerResponse): boolean {
  const total = totalPastLimit(next, current);
  if (total === undefined) return true;
  const limit = `an agent can hold at most ${AGENT_TOOL_ACTIONS_MAX} tool actions`;
  const message = `${limit}; this change would give it ${total}`;
  sendError(res, HTTP_BAD_REQUEST, 'too_many_actions', message);
  return false;
}

async function parsePut(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<PutAgentToolsRequest | undefined> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  return parseBody(PutAgentToolsRequest, raw, res);
}

async function describeGrant(
  tools: Client<typeof ToolAdmin>,
  userId: string,
  grant: AgentToolGrant,
): Promise<AgentToolEntry> {
  try {
    const t = await tools.getTool({ userId, toolId: grant.tool_id, version: grant.version });
    if (t.status !== TOOL_REVOKED) return { ...grant, name: t.name, description: t.description };
  } catch (err) {
    if (!(err instanceof ConnectError && err.code === Code.NotFound)) throw err;
  }
  return { ...grant, name: '', description: '', available: false };
}

async function getTools(
  deps: AgentToolsDeps & { agentAdmin: Client<typeof AgentAdmin> },
  tools: Client<typeof ToolAdmin>,
  c: { userId: string; agentId: string; res: ServerResponse },
): Promise<void> {
  const { userId, agentId, res } = c;
  if (!(await ownAgent(deps, userId, agentId, res))) return;
  try {
    const def = await deps.agentAdmin.getDefinition({ userId, agentId, version: 0 });
    const spec = specTools.parse(JSON.parse(new TextDecoder().decode(def.specJson)));
    const entries = await Promise.all(spec.tools.map((g) => describeGrant(tools, userId, g)));
    const body: GetAgentToolsResponse = { version: def.version, tools: entries };
    sendJson(res, HTTP_OK, body);
  } catch (err) {
    failDefinitionRead(res, err);
  }
}

/** Answer a failed definition read: 404 for an unknown agent, else the upstream failure. */
function failDefinitionRead(res: ServerResponse, err: unknown): void {
  if (err instanceof ConnectError && err.code === Code.NotFound) {
    return sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
  }
  sendUpstreamError(res, err, 'registry_unavailable');
}

/** Whether the PUT may save `next` (limit, then flag); reads the definition only when needed. */
async function putAllowed(
  deps: AgentToolsDeps & { agentAdmin: Client<typeof AgentAdmin> },
  c: { userId: string; agentId: string; res: ServerResponse },
  next: AgentToolGrant[],
): Promise<boolean> {
  const flagged = deps.nativeDevelopment !== true && next.some((t) => isSetupOnlyTool(t.tool_id));
  if (!flagged && totalPastLimit(next, []) === undefined) return true;
  const { userId, agentId, res } = c;
  try {
    const def = await deps.agentAdmin.getDefinition({ userId, agentId, version: 0 });
    const spec = specTools.parse(JSON.parse(new TextDecoder().decode(def.specJson)));
    const within = actionsWithinLimit(next, spec.tools, res);
    return within && flaggedToolsAllowed(deps, spec.tools, next, res);
  } catch (err) {
    failDefinitionRead(res, err);
    return false;
  }
}

async function putTools(
  deps: AgentToolsDeps & { agentAdmin: Client<typeof AgentAdmin> },
  tools: Client<typeof ToolAdmin>,
  c: { userId: string; agentId: string; req: IncomingMessage; res: ServerResponse },
): Promise<void> {
  const { userId, agentId, req, res } = c;
  const input = await parsePut(req, res);
  if (input === undefined) return;
  if (!(await ownAgent(deps, userId, agentId, res))) return;
  if (!(await putAllowed(deps, { userId, agentId, res }, input.tools))) return;
  if (!(await grantsValid(tools, userId, input.tools, res))) return;
  try {
    const r = await deps.agentAdmin.setAgentTools({
      userId,
      agentId,
      tools: input.tools.map(toGrantInit),
      expectedVersion: input.expected_version,
      acknowledge: input.acknowledge ?? false,
    });
    sendJson(res, HTTP_OK, toPutResponse(agentId, r));
  } catch (err) {
    await failRegistry({ deps, userId, agentId, res }, err);
  }
}

const toGrantInit = (t: AgentToolGrant) => ({
  toolId: t.tool_id,
  version: t.version,
  actions: t.actions,
});

/** The PUT response from the registry's SetAgentTools reply. */
function toPutResponse(
  agentId: string,
  r: {
    agent?: { id: string; handle: string; status: string; activeDefinitionVersion: number };
    definition?: { version: number };
    changed: boolean;
  },
): PutAgentToolsResponse {
  const active = r.agent?.activeDefinitionVersion ?? 0;
  return {
    agent: {
      id: r.agent?.id ?? agentId,
      handle: r.agent?.handle ?? '',
      status: r.agent?.status ?? '',
      version: active === 0 ? null : active,
    },
    changed: r.changed,
    version: r.definition?.version ?? active,
  };
}

/**
 * Handle `GET|PUT /v1/agents/:id/tools`: read and replace the per-agent tool allowlist. GET lists
 * the active definition's grants with each tool's name and description (a missing or revoked
 * tool is listed with `available: false`). PUT validates every grant against the tool registry
 * (422 `unknown_tool`, `tool_not_approved`, `tool_kind_unsupported` for a `code` tool,
 * `unknown_action`, `connection_write_not_enabled` for a write action on a listed connection
 * whose write is off; nothing is written), refuses a setup-only tool the agent does not hold while
 * NATIVE_DEVELOPMENT is off (422 `tool_not_available`), and then saves
 * a new definition version through the registry (409 `version_conflict` with the agent, 404 for an unknown or another user's agent). 400 for a bad id
 * or body, or (`too_many_actions`) a list over the agent's action limit and larger than the active one, 503 when the tool registry or registry admin is not configured.
 * @param deps - registry and tool registry clients.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 */
async function handleAgentTools(
  deps: AgentToolsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const { agentAdmin, toolAdmin } = deps;
  if (agentAdmin === undefined) return unavailable(res, 'agent_admin_unavailable');
  if (toolAdmin === undefined) return unavailable(res, 'tool_admin_unavailable');
  const agentId = AGENT_TOOLS_PATH.exec(path)?.[1] ?? '';
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  const full = { ...deps, agentAdmin };
  if (req.method === 'PUT') return putTools(full, toolAdmin, { userId, agentId, req, res });
  return getTools(full, toolAdmin, { userId, agentId, res });
}

/**
 * Route a request to the agent tools handlers.
 * @param deps - registry and tool registry clients.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when the request is not a tools route.
 */
export function dispatchAgentTools(
  deps: AgentToolsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isAgentToolsRoute(req.method, path)) return null;
  return handleAgentTools(deps, userId, req, path, res);
}
