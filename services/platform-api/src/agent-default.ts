import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import { SetDefaultAgentRequest } from '@magnet/api-contract';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import { failRegistry } from './agent-model.js';
import type { AgentModelDeps } from './agent-model.js';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 4096;
/** Registry FailedPrecondition message when the agent is archived. */
const NOT_ACTIVE = 'not_active';

/** Path of the set-default-agent endpoint (PUT). */
export const DEFAULT_AGENT_PATH = '/v1/me/default-agent';

/**
 * Read the JSON body; undefined when it is not JSON (the schema check then answers 400).
 * @param req - request.
 */
async function readBody(req: IncomingMessage): Promise<unknown> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    return undefined;
  }
}

/**
 * Validate the body against the contract; answers 400 `invalid_body` itself when it is not valid.
 * @param res - response.
 * @param raw - parsed JSON body.
 * @returns the validated request, or undefined after answering 400.
 */
function parseBody(res: ServerResponse, raw: unknown): SetDefaultAgentRequest | undefined {
  const parsed = SetDefaultAgentRequest.safeParse(raw);
  if (parsed.success) return parsed.data;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'body must be {agentId}');
  return undefined;
}

/**
 * Map a failed SetDefaultAgent call: an archived agent is 409 `agent_archived`; everything else
 * goes through the shared registry mapping (404 `not_found`, 503 `registry_unavailable`, ...).
 * @param deps - registry clients.
 * @param ids - caller and agent.
 * @param err - what the registry call threw.
 * @param res - response.
 */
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

/**
 * Handle `PUT /v1/me/default-agent` with body `{agentId}`: make the caller's active agent their
 * default. The user comes from the bearer token, never the body. Answers 200 `{defaultAgentId}`,
 * 400 `invalid_body`, 404 `not_found` for an unknown agent or one owned by another user, 409
 * `agent_archived` for an archived agent, and 503 `agent_admin_unavailable`/`registry_unavailable`.
 * @param deps - registry clients.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param res - response.
 */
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
  const input = parseBody(res, await readBody(req));
  if (input === undefined) return;
  const ids = { userId, agentId: input.agentId };
  try {
    await admin.setDefaultAgent(ids);
  } catch (err) {
    return failSetDefault(deps, ids, err, res);
  }
  sendJson(res, HTTP_OK, { defaultAgentId: input.agentId });
}

/**
 * Dispatch `PUT /v1/me/default-agent` to {@link setDefaultAgent}; null for any other request.
 * @param deps - registry clients.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when the route does not match.
 */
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
