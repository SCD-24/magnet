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

export const AGENT_TOOLS_PATH = /^\/v1\/agents\/([^/]+)\/tools$/;

export interface AgentToolsDeps {
  agents: Client<typeof Agents>;
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
  nativeDevelopment?: boolean | undefined;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_UNPROCESSABLE = 422;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 65_536;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const TOOL_APPROVED = 'approved';
const LINT_PASSED = 'passed';
const TOOL_REVOKED = 'revoked';
const UNSUPPORTED_KINDS: ReadonlySet<string> = new Set(['code']);

const anyInteger = (n: number): boolean => Number.isInteger(n);
const INTEGER_MESSAGE = 'Expected integer, received float';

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

export function totalPastLimit(next: Grants, current: Grants): number | undefined {
  const total = countAgentToolActions(next);
  const floor = Math.max(AGENT_TOOL_ACTIONS_MAX, countAgentToolActions(current));
  return total > floor ? total : undefined;
}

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

function failDefinitionRead(res: ServerResponse, err: unknown): void {
  if (err instanceof ConnectError && err.code === Code.NotFound) {
    return sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
  }
  sendUpstreamError(res, err, 'registry_unavailable');
}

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
