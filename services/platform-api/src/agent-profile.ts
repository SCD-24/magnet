import type { IncomingMessage, ServerResponse } from 'node:http';
import { UpdateAgentProfile } from '@magnet/api-contract';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { PROFILE_READ_BACK_MESSAGE, failRegistry, toAgentJson } from './agent-model.js';
import type { AgentModelDeps } from './agent-model.js';
import { parseBody } from './validation.js';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 262_144;
const MAX_INT32 = 2_147_483_647;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

interface ProfileInput {
  v: number;
  title?: string;
  description?: string;
  instructions?: string;
}

function validate(res: ServerResponse, raw: unknown): ProfileInput | undefined {
  const parsed = parseBody(UpdateAgentProfile, raw, res);
  if (parsed === undefined) return undefined;
  const { expected_version: v, title, description, instructions } = parsed;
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
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return;
  const input = validate(res, raw);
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
