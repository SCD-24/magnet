import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { FIRST_PARTY_TOOL_IDS, PutToolPermissionsRequest } from '@magnet/api-contract';
import type { ToolPermissionLevel, ToolPermissionsResponse } from '@magnet/api-contract';
import { ToolPermissionLevel as WireLevel } from '@magnet/guard-proto';
import type { AgentAdmin, ToolPermissionsResponse as WireResponse } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import { sendUpstreamError } from './upstream-errors.js';

/** Path of the tool permissions endpoint (GET, PUT); captures: agent id, tool id. */
export const AGENT_TOOL_PERMISSIONS_PATH = /^\/v1\/agents\/([^/]+)\/tools\/([^/]+)\/permissions$/;

/** Dependencies of the tool permissions endpoints. */
export interface AgentToolPermissionsDeps {
  /** Registry AgentAdmin client; absent without REGISTRY_MTLS_URL (routes answer 503). */
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 8192;
const ULID_PART = '[0-7][0-9A-HJKMNP-TV-Z]{25}';
const ULID = new RegExp(`^${ULID_PART}$`);
/** MCP tool id as tool-mcp-registry's mcpToolId builds it: mcp_<server ULID>_<sanitized name>. */
const MCP_TOOL_ID = new RegExp(`^mcp_${ULID_PART}_[A-Za-z0-9_-]+$`);

/** Whether `id` is a tool id: a user tool ULID, an MCP tool id or a first-party tool id. */
function isToolId(id: string): boolean {
  return (
    ULID.test(id) ||
    MCP_TOOL_ID.test(id) ||
    (FIRST_PARTY_TOOL_IDS as readonly string[]).includes(id)
  );
}

const TO_WIRE: Record<ToolPermissionLevel, WireLevel> = {
  allow: WireLevel.ALLOW,
  ask: WireLevel.ASK,
  deny: WireLevel.DENY,
};
const FROM_WIRE = new Map<WireLevel, ToolPermissionLevel>([
  [WireLevel.ALLOW, 'allow'],
  [WireLevel.ASK, 'ask'],
  [WireLevel.DENY, 'deny'],
]);

/** Registry codes the routes answer themselves: status and error code. */
const MAPPED = new Map<Code, [number, string]>([
  [Code.NotFound, [HTTP_NOT_FOUND, 'not_found']],
  [Code.InvalidArgument, [HTTP_BAD_REQUEST, 'invalid_request']],
  [Code.FailedPrecondition, [HTTP_CONFLICT, 'permission_not_changeable']],
]);

/**
 * Whether a request is the tool permissions route.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isAgentToolPermissionsRoute(method: string | undefined, path: string): boolean {
  return AGENT_TOOL_PERMISSIONS_PATH.test(path) && (method === 'GET' || method === 'PUT');
}

function toResponse(r: WireResponse): ToolPermissionsResponse {
  return {
    toolId: r.toolId,
    actions: r.actions.map((a) => ({
      action: a.action,
      level: FROM_WIRE.get(a.level) ?? 'ask',
      riskClass: a.riskClass === '' ? 'unknown' : a.riskClass,
    })),
  };
}

function fail(res: ServerResponse, err: unknown): void {
  const mapped = err instanceof ConnectError ? MAPPED.get(err.code) : undefined;
  if (mapped !== undefined && err instanceof ConnectError) {
    return sendError(res, mapped[0], mapped[1], err.rawMessage);
  }
  sendUpstreamError(res, err, 'registry_unavailable');
}

/** The validated PUT body; undefined after answering 400 or 413. */
async function parsePut(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<PutToolPermissionsRequest | undefined> {
  let raw: unknown;
  try {
    raw = await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
      return undefined;
    }
  }
  const parsed = PutToolPermissionsRequest.safeParse(raw);
  if (parsed.success) return parsed.data;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'invalid fields: actions');
  return undefined;
}

interface Call {
  admin: Client<typeof AgentAdmin>;
  userId: string;
  agentId: string;
  toolId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

async function get(c: Call): Promise<void> {
  const { admin, userId, agentId, toolId, res } = c;
  try {
    const r = await admin.getToolPermissions({ userId, agentId, toolId });
    sendJson(res, HTTP_OK, toResponse(r));
  } catch (err) {
    fail(res, err);
  }
}

async function put(c: Call): Promise<void> {
  const { admin, userId, agentId, toolId, req, res } = c;
  const input = await parsePut(req, res);
  if (input === undefined) return;
  const actions = input.actions.map((a) => ({ action: a.action, level: TO_WIRE[a.level] }));
  try {
    const r = await admin.setToolPermissions({ userId, agentId, toolId, actions });
    sendJson(res, HTTP_OK, toResponse(r));
  } catch (err) {
    fail(res, err);
  }
}

/**
 * Route `GET|PUT /v1/agents/:id/tools/:toolId/permissions`: read and change the level
 * (allow | ask | deny) of each action of a tool on the caller's agent. Registry NotFound answers
 * 404 (unknown or another user's agent, tool not on the allowlist), InvalidArgument 400,
 * FailedPrecondition 409 (built-in tool levels cannot be changed except files delete and routines delete); an invalid
 * body or id is 400 and a missing registry client 503. A tool id is a user tool ULID, an MCP tool
 * id (mcp_<server ULID>_<name>) or a built-in id (files, web_fetch, web_search).
 * @param deps - registry AgentAdmin client.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when the request is not this route.
 */
export function dispatchAgentToolPermissions(
  deps: AgentToolPermissionsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isAgentToolPermissionsRoute(req.method, path)) return null;
  const { agentAdmin: admin } = deps;
  if (admin === undefined) {
    sendError(res, HTTP_UNAVAILABLE, 'agent_admin_unavailable', 'agent admin unavailable');
    return Promise.resolve();
  }
  const [, agentId = '', toolId = ''] = AGENT_TOOL_PERMISSIONS_PATH.exec(path) ?? [];
  if (!ULID.test(agentId) || !isToolId(toolId)) {
    sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent or tool id');
    return Promise.resolve();
  }
  const call = { admin, userId, agentId, toolId, req, res };
  return req.method === 'PUT' ? put(call) : get(call);
}
