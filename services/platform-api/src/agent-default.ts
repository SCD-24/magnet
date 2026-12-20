import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import { SetDefaultAgentRequest } from '@magnet/api-contract';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { failRegistry } from './agent-model.js';
import type { AgentModelDeps } from './agent-model.js';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 4096;
const NOT_ACTIVE = 'not_active';

export const DEFAULT_AGENT_PATH = '/v1/me/default-agent';

function parseBody(res: ServerResponse, raw: unknown): SetDefaultAgentRequest | undefined {
  const parsed = SetDefaultAgentRequest.safeParse(raw);
  if (parsed.success) return parsed.data;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'body must be {agentId}');
  return undefined;
}

async function failSetDefault(
  deps: AgentModelDeps,
  ids: { userId: string; agentId: string },
  err: unknown,
  res: ServerResponse,
): Promise<void> {
  if (
    err instanceof ConnectError &&
    err.code === Code.FailedPrecondition &&
    err.rawMessage === NOT_ACTIVE
  ) {
    return sendError(res, HTTP_CONFLICT, 'agent_archived', 'the agent is archived');
  }
  return failRegistry({ deps, ...ids, res }, err);
}

export async function setDefaultAgent(
  deps: AgentModelDeps,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const admin = deps.agentAdmin;
  if (admin === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'agent_admin_unavailable', 'agent admin unavailable');
  }
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return;
  const input = parseBody(res, raw);
  if (input === undefined) return;
  const ids = { userId, agentId: input.agentId };
  try {
    await admin.setDefaultAgent(ids);
  } catch (err) {
    return failSetDefault(deps, ids, err, res);
  }
  sendJson(res, HTTP_OK, { defaultAgentId: input.agentId });
}

export function dispatchDefaultAgent(
  deps: AgentModelDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (req.method !== 'PUT' || path !== DEFAULT_AGENT_PATH) return null;
  return setDefaultAgent(deps, userId, req, res);
}
