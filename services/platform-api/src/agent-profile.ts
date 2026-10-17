import type { IncomingMessage, ServerResponse } from 'node:http';
import { UpdateAgentProfile } from '@magnet/api-contract';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import { PROFILE_READ_BACK_MESSAGE, failRegistry, toAgentJson } from './agent-model.js';
import type { AgentModelDeps } from './agent-model.js';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
// Instructions may be 32768 characters (up to 4 bytes each as UTF-8) plus JSON escaping.
const MAX_BODY_BYTES = 262_144;
const MAX_INT32 = 2_147_483_647;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

async function body(req: IncomingMessage): Promise<unknown> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    return undefined;
  }
}

interface ProfileInput {
  v: number;
  title?: string;
  description?: string;
  instructions?: string;
}

function validate(res: ServerResponse, raw: unknown): ProfileInput | undefined {
  const parsed = UpdateAgentProfile.safeParse(raw);
  if (!parsed.success) {
    const fields = parsed.error.issues.flatMap((i) =>
      i.code === 'unrecognized_keys' ? i.keys : i.path.map(String),
    );
    const names = [...new Set(fields)];
    const detail = names.length > 0 ? names.join(', ') : 'body';
    sendError(res, HTTP_BAD_REQUEST, 'invalid_body', `invalid fields: ${detail}`);
    return undefined;
  }
  const { expected_version: v, title, description, instructions } = parsed.data;
  if (v > MAX_INT32) {
    sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'invalid fields: expected_version');
    return undefined;
  }
  return {
    v,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(instructions === undefined ? {} : { instructions }),
  };
}

/**
 * Handle PATCH /v1/agents/:id: change the agent's title, description and/or instructions.
 * Answers 200 with the agent as GET returns it, 400 `invalid_body`/`invalid_id`, 404 for an agent
 * the caller does not own, 409 `version_conflict` (carrying the current agent) when
 * `expected_version` is stale, and 503 `registry_unavailable`/`agent_admin_unavailable`.
 * @param deps - registry clients.
 * @param userId - authenticated caller.
 * @param agentId - agent id from the path.
 * @param req - request.
 * @param res - response.
 */
export async function patchAgentProfile(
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
  const input = validate(res, await body(req));
  if (input === undefined) return;
  try {
    await admin.updateAgentProfile(request(userId, agentId, input));
  } catch (err) {
    return failRegistry({ deps, userId, agentId, res }, err);
  }
  await sendSaved(deps, userId, agentId, res);
}

function request(userId: string, agentId: string, input: ProfileInput) {
  return {
    userId,
    agentId,
    expectedVersion: input.v,
    ...(input.title === undefined ? {} : { name: input.title }),
    ...(input.description === undefined ? {} : { description: input.description }),
    ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
  };
}

// The save is committed: a read-back failure must not be reported as a failed save.
async function sendSaved(
  deps: AgentModelDeps,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<void> {
  try {
    sendJson(res, HTTP_OK, toAgentJson(await deps.agents.getAgent({ userId, agentId })));
  } catch {
    sendError(res, HTTP_BAD_GATEWAY, 'agent_read_failed', PROFILE_READ_BACK_MESSAGE);
  }
}
