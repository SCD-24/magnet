import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import { sendError, sendJson } from '@magnet/service-kit';
import { conflict, parseQuery } from './agent-archive.js';
import { failRegistry, toAgentJson } from './agent-model.js';
import type { AgentModelDeps } from './agent-model.js';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const READ_BACK_MESSAGE = 'agent restored; re-read the agent with GET /v1/agents/:id';

export const AGENT_UNARCHIVE_PATH = /^\/v1\/agents\/([^/:]+):unarchive$/;

export async function unarchiveAgent(
  deps: AgentModelDeps,
  userId: string,
  agentId: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  const admin = deps.agentAdmin;
  if (admin === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'agent_admin_unavailable', 'agent admin unavailable');
  }
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  const expectedVersion = parseQuery(q, res);
  if (expectedVersion === undefined) return;
  const ids = { userId, agentId };
  try {
    await admin.unarchiveAgent({ ...ids, expectedVersion });
  } catch (err) {
    return failUnarchive(deps, ids, err, res);
  }
  await sendRestored(deps, ids, res);
}

function failUnarchive(
  deps: AgentModelDeps,
  ids: { userId: string; agentId: string },
  err: unknown,
  res: ServerResponse,
): Promise<void> {
  if (err instanceof ConnectError && err.code === Code.Aborted) {
    return conflict(deps, ids, err, res);
  }
  return failRegistry({ deps, ...ids, res }, err);
}

async function sendRestored(
  deps: AgentModelDeps,
  ids: { userId: string; agentId: string },
  res: ServerResponse,
): Promise<void> {
  try {
    sendJson(res, HTTP_OK, toAgentJson(await deps.agents.getAgent(ids)));
  } catch {
    sendError(res, HTTP_BAD_GATEWAY, 'agent_read_failed', READ_BACK_MESSAGE);
  }
}
