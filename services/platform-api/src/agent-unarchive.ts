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

/** Path of the unarchive endpoint (POST); capture 1 is the agent id. */
export const AGENT_UNARCHIVE_PATH = /^\/v1\/agents\/([^/:]+):unarchive$/;

/**
 * Handle `POST /v1/agents/:id:unarchive?expected_version=N`: restore the caller's archived agent
 * so it receives messages, routines and mentions again. Answers 200 with the agent as GET returns
 * it (also for an agent that is not archived, so a retry is safe), 400 `invalid_id`/`invalid_query`,
 * 404 `not_found` for an unknown agent or one owned by another user, 409 `version_conflict`
 * (carrying the current agent) for a stale `expected_version`, and 503
 * `agent_admin_unavailable`/`registry_unavailable`.
 * @param deps - registry clients.
 * @param userId - authenticated caller.
 * @param agentId - agent id from the path.
 * @param q - query parameters (`expected_version`).
 * @param res - response.
 */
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

/** Map a registry unarchive failure to its HTTP answer. */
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

// The restore is committed: a read-back failure must not be reported as a failed restore.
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
