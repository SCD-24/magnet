import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { AgentAdmin, Agents } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonBody, sendJson } from '@magnet/service-kit';
import { z } from 'zod';

/** Path of the agent model endpoint; capture 1 is the agent id. */
export const AGENT_MODEL_PATH = /^\/v1\/agents\/([^/]+)\/model$/;

/** Dependencies of the agent model endpoint. */
export interface AgentModelDeps {
  /** Registry Agents client, used to read the agent back after a save. */
  agents: Client<typeof Agents>;
  /** Registry AgentAdmin client; absent without REGISTRY_MTLS_URL (route answers 503). */
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
}

/** Agent fields as the registry returns them. */
export interface AgentLike {
  id: string;
  handle: string;
  status: string;
  modelClass: string;
  definitionVersion: string;
  modelProvider: string;
  modelId: string;
}

/** Public JSON shape of an agent. */
export interface AgentJson {
  id: string;
  handle: string;
  status: string;
  modelClass: string;
  version: number | null;
  model_provider: string | null;
  model_id: string | null;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const READ_BACK_MESSAGE = 'model saved; re-read the agent with GET /v1/agents/:id';
const MAX_BODY_BYTES = 4096;
const MAX_MODEL_LEN = 256;
const MAX_INT32 = 2_147_483_647;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const PROVIDERS = ['anthropic', 'openai', 'openrouter'];
const PRECONDITIONS = ['eval_required', 'eval_failed', 'no_active_definition'];

const modelBody = z
  .object({
    model_provider: z.string(),
    model_id: z.string().max(MAX_MODEL_LEN),
    expected_version: z.number().int().min(1).max(MAX_INT32),
  })
  .strict();

/**
 * Serialize a registry agent to the public snake_case JSON shape.
 * @param a - registry agent.
 */
export function toAgentJson(a: AgentLike): AgentJson {
  return {
    id: a.id,
    handle: a.handle,
    status: a.status,
    modelClass: a.modelClass,
    version: a.definitionVersion === '' ? null : Number(a.definitionVersion),
    model_provider: a.modelProvider === '' ? null : a.modelProvider,
    model_id: a.modelId === '' ? null : a.modelId,
  };
}

/**
 * Write an error body of exactly {code, message}.
 * @param res - response.
 * @param status - HTTP status.
 * @param code - machine-readable code.
 * @param message - human-readable message.
 */
export function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  sendJson(res, status, { code, message });
}

async function body(req: IncomingMessage): Promise<unknown> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    return undefined;
  }
}

interface FailCtx {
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
    sendJson(c.res, HTTP_CONFLICT, {
      code: 'version_conflict',
      message: c.err.rawMessage,
      agent: toAgentJson(agent),
    });
  } catch {
    sendError(c.res, HTTP_BAD_GATEWAY, 'registry_unavailable', 'registry unavailable');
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

async function fail(c: Omit<FailCtx, 'err'>, err: unknown): Promise<void> {
  const handler = err instanceof ConnectError ? REGISTRY_ERRORS[err.code] : undefined;
  if (handler !== undefined && err instanceof ConnectError) return handler({ ...c, err });
  sendError(c.res, HTTP_BAD_GATEWAY, 'registry_unavailable', 'registry unavailable');
}

interface ModelInput {
  provider: string;
  model: string;
  v: number;
}

function validate(res: ServerResponse, raw: unknown): ModelInput | undefined {
  const parsed = modelBody.safeParse(raw);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.flatMap((i) => i.path.map(String)))];
    const detail = fields.length > 0 ? fields.join(', ') : 'body';
    sendError(res, HTTP_BAD_REQUEST, 'invalid_body', `invalid fields: ${detail}`);
    return undefined;
  }
  const { model_provider: provider, model_id: model, expected_version: v } = parsed.data;
  const incomplete = (provider === '') !== (model === '');
  if (incomplete) {
    sendError(res, HTTP_BAD_REQUEST, 'model_incomplete', 'model_provider and model_id go together');
  } else if (provider !== '' && !PROVIDERS.includes(provider)) {
    const msg = `provider must be one of ${PROVIDERS.join(', ')}`;
    sendError(res, HTTP_BAD_REQUEST, 'unknown_provider', msg);
  } else {
    return { provider, model, v };
  }
  return undefined;
}

/**
 * Handle PUT /v1/agents/:id/model.
 * @param deps - registry clients.
 * @param userId - authenticated caller.
 * @param agentId - agent id from the path.
 * @param req - request.
 * @param res - response.
 */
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
  const input = validate(res, await body(req));
  if (input === undefined) return;
  await save(deps, admin, { userId, agentId, res }, input);
}

async function save(
  deps: AgentModelDeps,
  admin: Client<typeof AgentAdmin>,
  c: Omit<FailCtx, 'err' | 'deps'>,
  input: ModelInput,
): Promise<void> {
  const { userId, agentId, res } = c;
  try {
    const { provider, model, v: expectedVersion } = input;
    const req = { userId, agentId, provider, model, expectedVersion };
    await admin.setAgentModel(req);
  } catch (err) {
    return fail({ deps, userId, agentId, res }, err);
  }
  // The save is committed: a read-back failure must not be reported as a failed save.
  try {
    sendJson(res, HTTP_OK, toAgentJson(await deps.agents.getAgent({ userId, agentId })));
  } catch {
    sendError(res, HTTP_BAD_GATEWAY, 'agent_read_failed', READ_BACK_MESSAGE);
  }
}
