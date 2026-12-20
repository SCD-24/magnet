import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { AgentEffort, SetAgentModelFields } from '@magnet/api-contract';
import type { Agent, AgentDetail, EffectiveModel } from '@magnet/api-contract';
import { ModelResolveStatus, ModelSource, TaskClass } from '@magnet/guard-proto';
import type { AgentAdmin, Agents, ModelGateway } from '@magnet/guard-proto';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { sendUpstreamError } from './upstream-errors.js';
import { parseBody } from './validation.js';

export const AGENT_MODEL_PATH = /^\/v1\/agents\/([^/]+)\/model$/;

export interface AgentModelDeps {
  agents: Client<typeof Agents>;
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
  models?: Client<typeof ModelGateway> | undefined;
}

export interface AgentLike {
  id: string;
  handle: string;
  status: string;
  name: string;
  description: string;
  instructions: string;
  modelClass: string;
  definitionVersion: string;
  modelProvider: string;
  modelId: string;
  effort?: string;
}

export type AgentJson = Agent;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const READ_BACK_MESSAGE = 'model saved; re-read the agent with GET /v1/agents/:id';
export const PROFILE_READ_BACK_MESSAGE = 'profile saved; re-read the agent with GET /v1/agents/:id';
const MAX_BODY_BYTES = 4096;
const MAX_INT32 = 2_147_483_647;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
export const PROVIDERS = ['anthropic', 'openai', 'openrouter', 'gemini'];
const MODEL_NOT_AVAILABLE =
  'That model is not available for your connected providers. Pick one from the list.';
const PRECONDITIONS = ['no_active_definition'];

const modelBody = SetAgentModelFields.extend({
  expected_version: SetAgentModelFields.shape.expected_version.max(MAX_INT32),
}).strict();

export function toAgentJson(a: AgentLike): AgentJson {
  return {
    id: a.id,
    handle: a.handle,
    status: a.status,
    title: a.name,
    description: a.description,
    instructions: a.instructions,
    modelClass: a.modelClass,
    version: a.definitionVersion === '' ? null : Number(a.definitionVersion),
    model_provider: a.modelProvider === '' ? null : a.modelProvider,
    model_id: a.modelId === '' ? null : a.modelId,
    ...effortField(a.effort),
  };
}

function effortField(raw: string | undefined): Pick<AgentJson, 'effort'> {
  const parsed = AgentEffort.safeParse(raw);
  return parsed.success ? { effort: parsed.data } : {};
}

export const EFFECTIVE_MODEL_TIMEOUT_MS = 1500;

const SOURCES: Partial<Record<ModelSource, EffectiveModel['source']>> = {
  [ModelSource.AGENT_OVERRIDE]: 'agent',
  [ModelSource.CLASS_DEFAULT]: 'default',
};

const STATUSES: Partial<Record<ModelResolveStatus, EffectiveModel['status']>> = {
  [ModelResolveStatus.OK]: 'ok',
  [ModelResolveStatus.PROVIDER_NOT_CONNECTED]: 'provider_not_connected',
  [ModelResolveStatus.PROVIDER_NEEDS_REAUTH]: 'provider_needs_reauth',
  [ModelResolveStatus.MODEL_NOT_ALLOWED]: 'model_not_allowed',
};

export async function resolveEffectiveModel(
  deps: Pick<AgentModelDeps, 'models'>,
  userId: string,
  a: AgentLike,
): Promise<EffectiveModel | null> {
  if (deps.models === undefined) return null;
  const pinned = a.modelProvider !== '' && a.modelId !== '';
  const req = {
    userId,
    taskClass: a.modelClass === 'triage' ? TaskClass.TRIAGE : TaskClass.COORDINATOR,
    provider: pinned ? a.modelProvider : '',
    model: pinned ? a.modelId : '',
  };
  try {
    const r = await deps.models.resolveModel(req, { timeoutMs: EFFECTIVE_MODEL_TIMEOUT_MS });
    const source = SOURCES[r.source];
    const status = STATUSES[r.status];
    if (source === undefined || status === undefined) return null;
    return { provider: r.provider, model: r.model, source, status };
  } catch {
    return null;
  }
}

export function toAgentDetailJson(
  a: AgentLike,
  effectiveModel: EffectiveModel | null,
): AgentDetail {
  return { ...toAgentJson(a), effective_model: effectiveModel };
}

export interface FailCtx {
  deps: AgentModelDeps;
  userId: string;
  agentId: string;
  res: ServerResponse;
  err: ConnectError;
}

const simple =
  (status: number, code: string) =>
  (c: FailCtx): Promise<void> => {
    sendError(c.res, status, code, c.err.rawMessage);
    return Promise.resolve();
  };

async function conflict(c: FailCtx): Promise<void> {
  try {
    const agent = await c.deps.agents.getAgent({ userId: c.userId, agentId: c.agentId });
    const msg = c.err.rawMessage;
    sendError(c.res, HTTP_CONFLICT, 'version_conflict', msg, { agent: toAgentJson(agent) });
  } catch (readErr) {
    sendUpstreamError(c.res, readErr, 'registry_unavailable');
  }
}

function precondition(c: FailCtx): Promise<void> {
  const known = PRECONDITIONS.includes(c.err.rawMessage);
  const code = known ? c.err.rawMessage : 'precondition_failed';
  return simple(HTTP_UNPROCESSABLE, code)(c);
}

const REGISTRY_ERRORS: Partial<Record<Code, (c: FailCtx) => Promise<void>>> = {
  [Code.InvalidArgument]: simple(HTTP_BAD_REQUEST, 'invalid_argument'),
  [Code.PermissionDenied]: simple(HTTP_FORBIDDEN, 'forbidden'),
  [Code.NotFound]: simple(HTTP_NOT_FOUND, 'not_found'),
  [Code.Aborted]: conflict,
  [Code.FailedPrecondition]: precondition,
};

export async function failRegistry(c: Omit<FailCtx, 'err'>, err: unknown): Promise<void> {
  const handler = err instanceof ConnectError ? REGISTRY_ERRORS[err.code] : undefined;
  if (handler !== undefined && err instanceof ConnectError) return handler({ ...c, err });
  sendUpstreamError(c.res, err, 'registry_unavailable');
}

interface ModelInput {
  provider: string;
  model: string;
  v: number;
  acknowledge: boolean;
}

function validate(res: ServerResponse, raw: unknown): ModelInput | undefined {
  const parsed = parseBody(modelBody, raw, res);
  if (parsed === undefined) return undefined;
  const { provider, model, expected_version: v, acknowledge = false } = parsed;
  if (!checkModelPair(res, provider, model)) return undefined;
  return { provider, model, v, acknowledge };
}

export function checkModelPair(res: ServerResponse, provider: string, model: string): boolean {
  if ((provider === '') !== (model === '')) {
    sendError(res, HTTP_BAD_REQUEST, 'model_incomplete', 'model_provider and model_id go together');
    return false;
  }
  if (provider !== '' && !PROVIDERS.includes(provider)) {
    const msg = `provider must be one of ${PROVIDERS.join(', ')}`;
    sendError(res, HTTP_BAD_REQUEST, 'unknown_provider', msg);
    return false;
  }
  return true;
}

export async function putAgentModel(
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
  if (!(await modelAvailable(deps, userId, input, res))) return;
  await save(deps, admin, { userId, agentId, res }, input);
}

export async function modelAvailable(
  deps: Pick<AgentModelDeps, 'models'>,
  userId: string,
  input: { provider: string; model: string },
  res: ServerResponse,
): Promise<boolean> {
  const { provider, model } = input;
  if (deps.models === undefined || (provider === '' && model === '')) return true;
  try {
    const r = await deps.models.listModels({ userId });
    if (r.models.some((m) => m.provider === provider && m.model === model)) return true;
    if (r.degraded) {
      sendGatewayError(res, new ConnectError('catalogue degraded', Code.Unavailable));
    } else {
      sendError(res, HTTP_BAD_REQUEST, 'model_not_available', MODEL_NOT_AVAILABLE);
    }
  } catch (err) {
    sendGatewayError(res, err);
  }
  return false;
}

export function sendGatewayError(res: ServerResponse, err: unknown): void {
  if (err instanceof ConnectError && err.code === Code.Unavailable) {
    sendError(res, HTTP_UNAVAILABLE, 'unavailable', 'model gateway unavailable');
  } else {
    sendError(res, HTTP_BAD_GATEWAY, 'bad_gateway', 'model gateway error');
  }
}

async function save(
  deps: AgentModelDeps,
  admin: Client<typeof AgentAdmin>,
  c: Omit<FailCtx, 'err' | 'deps'>,
  input: ModelInput,
): Promise<void> {
  const { userId, agentId, res } = c;
  try {
    const { provider, model, v: expectedVersion, acknowledge } = input;
    const req = { userId, agentId, provider, model, expectedVersion, acknowledge };
    await admin.setAgentModel(req);
  } catch (err) {
    return failRegistry({ deps, userId, agentId, res }, err);
  }
  try {
    sendJson(res, HTTP_OK, toAgentJson(await deps.agents.getAgent({ userId, agentId })));
  } catch {
    sendError(res, HTTP_BAD_GATEWAY, 'agent_read_failed', READ_BACK_MESSAGE);
  }
}
