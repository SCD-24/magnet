import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { SetAgentEffort } from '@magnet/api-contract';
import type { AgentAdmin } from '@magnet/guard-proto';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import {
  failRegistry,
  resolveEffectiveModel,
  sendGatewayError,
  toAgentJson,
} from './agent-model.js';
import type { AgentLike, AgentModelDeps, FailCtx } from './agent-model.js';
import { ULID } from './paging.js';
import { parseBody } from './validation.js';

/** Path of the agent effort endpoint; capture 1 is the agent id. */
export const AGENT_EFFORT_PATH = /^\/v1\/agents\/([^/]+)\/effort$/;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNPROCESSABLE = 422;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 1024;
const MAX_INT32 = 2_147_483_647;
const READ_BACK_MESSAGE = 'effort saved; re-read the agent with GET /v1/agents/:id';

/** Contract body; this service adds only the int32 cap on the version. */
const effortBody = SetAgentEffort.extend({
  expected_version: SetAgentEffort.shape.expected_version.max(MAX_INT32),
}).strict();

type Target = Omit<FailCtx, 'err'>;
interface ModelRef {
  provider: string;
  model: string;
}

/**
 * The model the agent runs on now: its pinned model, else what the gateway resolves. Both empty
 * when nothing resolves; null when the gateway could not be asked.
 */
async function currentModel(t: Target, a: AgentLike): Promise<ModelRef | null> {
  if (a.modelProvider !== '' && a.modelId !== '') {
    return { provider: a.modelProvider, model: a.modelId };
  }
  return resolveEffectiveModel(t.deps, t.userId, a);
}

function unavailable(res: ServerResponse): false {
  sendGatewayError(res, new ConnectError('catalogue unavailable', Code.Unavailable));
  return false;
}

/**
 * Whether the catalogue allows effort on the model; answers the error itself when not. A model the
 * catalogue does not list is not known to lack effort, so it is allowed. A degraded catalogue
 * cannot refuse a model for good: 503, to retry.
 */
async function catalogueAllows(t: Target, ref: ModelRef): Promise<boolean> {
  const { models, userId, res } = { models: t.deps.models, userId: t.userId, res: t.res };
  if (models === undefined) return true;
  try {
    const r = await models.listModels({ userId });
    const found = r.models.find((m) => m.provider === ref.provider && m.model === ref.model);
    if (found === undefined || found.supportsEffort) return true;
    if (r.degraded) return unavailable(res);
    const message = 'the agent’s current model does not support reasoning effort';
    sendError(res, HTTP_UNPROCESSABLE, 'effort_unsupported', message);
  } catch (err) {
    sendGatewayError(res, err);
  }
  return false;
}

/** Whether effort may be set on the agent's current model; answers the error itself when not. */
async function effortSupported(t: Target): Promise<boolean> {
  if (t.deps.models === undefined) return true;
  let agent: AgentLike;
  try {
    agent = await t.deps.agents.getAgent({ userId: t.userId, agentId: t.agentId });
  } catch (err) {
    await failRegistry(t, err);
    return false;
  }
  const ref = await currentModel(t, agent);
  if (ref === null) return unavailable(t.res);
  return catalogueAllows(t, ref);
}

async function save(
  t: Target,
  admin: Client<typeof AgentAdmin>,
  effort: string,
  expectedVersion: number,
): Promise<void> {
  const ids = { userId: t.userId, agentId: t.agentId };
  try {
    await admin.setAgentEffort({ ...ids, effort, expectedVersion });
  } catch (err) {
    return failRegistry(t, err);
  }
  // The save is committed: a read-back failure must not be reported as a failed save.
  try {
    sendJson(t.res, HTTP_OK, toAgentJson(await t.deps.agents.getAgent(ids)));
  } catch {
    sendError(t.res, HTTP_BAD_GATEWAY, 'agent_read_failed', READ_BACK_MESSAGE);
  }
}

/**
 * Handle PUT /v1/agents/:id/effort: set the agent's reasoning effort, or clear it with null
 * (always allowed).
 * @param deps - registry clients and model gateway.
 * @param userId - authenticated caller.
 * @param agentId - agent id from the path.
 * @param req - request.
 * @param res - response.
 */
export async function putAgentEffort(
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
  const body = parseBody(effortBody, raw, res);
  if (body === undefined) return;
  const target = { deps, userId, agentId, res };
  if (body.effort !== null && !(await effortSupported(target))) return;
  await save(target, admin, body.effort ?? '', body.expected_version);
}
