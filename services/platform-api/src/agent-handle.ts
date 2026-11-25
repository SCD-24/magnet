import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import { RenameAgentHandle } from '@magnet/api-contract';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { failRegistry, toAgentJson } from './agent-model.js';
import type { AgentModelDeps, FailCtx } from './agent-model.js';
import { parseBody } from './validation.js';

/** Path of the agent handle endpoint; capture 1 is the agent id. */
export const AGENT_HANDLE_PATH = /^\/v1\/agents\/([^/]+)\/handle$/;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 4096;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const NOT_ACTIVE = 'not_active';
const READ_BACK_MESSAGE = 'handle saved; re-read the agent with GET /v1/agents/:id';

/**
 * Handle PUT /v1/agents/:id/handle: rename the agent's @handle. The old handle keeps reaching the
 * agent for 30 days (registry). Answers 200 with the agent in the list shape (toAgentJson), not the
 * GET /v1/agents/:id detail shape with `effective_model`, 400
 * `invalid_body`/`invalid_id`, 404 for an agent the caller does not own, 409 `handle_taken` (taken,
 * reserved by the registry) or `not_active` (archived agent), and 503
 * `registry_unavailable`/`agent_admin_unavailable`.
 * @param deps - registry clients.
 * @param userId - authenticated caller.
 * @param agentId - agent id from the path.
 * @param req - request.
 * @param res - response.
 */
export async function putAgentHandle(
  deps: AgentModelDeps,
  userId: string,
  agentId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const admin = deps.agentAdmin;
  if (admin === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'agent_admin_unavailable', 'agent admin unavailable');
  }
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return;
  const body = parseBody(RenameAgentHandle, raw, res);
  if (body === undefined) return;
  try {
    await admin.renameHandle({ userId, agentId, newHandle: body.handle });
  } catch (err) {
    return failRename({ deps, userId, agentId, res }, err);
  }
  await sendSaved(deps, userId, agentId, res);
}

// AlreadyExists is a taken or registry-reserved handle; an archived agent cannot be renamed.
function failRename(c: Omit<FailCtx, 'err'>, err: unknown): Promise<void> {
  if (err instanceof ConnectError) {
    const { code, rawMessage } = err;
    if (code === Code.AlreadyExists) {
      sendError(c.res, HTTP_CONFLICT, 'handle_taken', rawMessage);
      return Promise.resolve();
    }
    if (code === Code.FailedPrecondition && rawMessage === NOT_ACTIVE) {
      sendError(c.res, HTTP_CONFLICT, NOT_ACTIVE, rawMessage);
      return Promise.resolve();
    }
  }
  return failRegistry(c, err);
}

// The rename is committed: a read-back failure must not be reported as a failed rename.
async function sendSaved(
  deps: AgentModelDeps,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<void> {
  try {
    sendJson(res, HTTP_OK, toAgentJson(await deps.agents.getAgent({ userId, agentId })));
  } catch {
    sendError(res, HTTP_BAD_GATEWAY, 'agent_read_failed', READ_BACK_MESSAGE);
  }
}
