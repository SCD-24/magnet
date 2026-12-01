import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { CreateAgentRequest, DEFAULT_AGENT_TOOLS, isReservedHandle } from '@magnet/api-contract';
import type { AgentToolGrant } from '@magnet/api-contract';
import { TaskClass } from '@magnet/guard-proto';
import type { AgentAdmin } from '@magnet/guard-proto';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import {
  PROVIDERS,
  checkModelPair,
  modelAvailable,
  sendGatewayError,
  toAgentJson,
} from './agent-model.js';
import type { AgentModelDeps } from './agent-model.js';
import { actionsWithinLimit, totalPastLimit } from './agent-tools.js';
import { defaultDevGate } from './dev-gate-default.js';
import { builtinTexts, setupSkillsWritten, startingPoint } from './agent-create-start.js';
import type { StartDeps, StartingTexts } from './agent-create-start.js';
import type { SpecSetup } from './setup-skill-rows.js';
import { sendUpstreamError } from './upstream-errors.js';
import { sendInvalidFields } from './validation.js';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 4096;
const KEY_MAX = 128;
const FIRST_VERSION = 1;
const READ_BACK_MESSAGE = 'agent created; re-read it with GET /v1/agents/:id';
const HANDLE_FORMAT_MESSAGE = 'handle must be 3-32 letters, digits or -';
const HANDLE_RESERVED_MESSAGE = 'handle is reserved';
const SKILLS_FAILED = { warning: 'setup_skills_failed' };

export type { StartingTexts } from './agent-create-start.js';

/** The agent definition spec a request builds (validated again by the registry). */
export interface CreateSpec {
  name: string;
  description?: string;
  instructions: string;
  model?: ModelPick;
  tools: AgentToolGrant[];
  /** The setup the agent starts with; absent for General. */
  setup?: SpecSetup;
}

/** The provider and model id recorded in a spec. */
export interface ModelPick {
  provider: string;
  id: string;
}

type Admin = Client<typeof AgentAdmin>;
type Parsed = CreateAgentRequest;

/**
 * {@link AgentModelDeps} plus the pool the caller's tool preferences, templates and setups are
 * read from, the setup flag, the tool registry client and the logger.
 */
export type CreateAgentDeps = AgentModelDeps &
  StartDeps & { pool?: pg.Pool | undefined; logger?: Logger | undefined };

interface Ctx {
  deps: CreateAgentDeps;
  admin: Admin;
  userId: string;
  res: ServerResponse;
}

/**
 * Build the spec_json content for a create request. Every new agent starts with the
 * first-party tools in its allowlist (DEFAULT_AGENT_TOOLS unless the caller's preferences say
 * otherwise); the registry grants them.
 * @param req - parsed request (handle is `@`-prefixed).
 * @param model - resolved model, or null for none.
 * @param tools - the allowlist to start with; defaults to DEFAULT_AGENT_TOOLS.
 * @param template - the texts to start from; defaults to the selection's built-in texts.
 * @returns the definition spec.
 */
export function buildCreateSpec(
  req: Parsed,
  model: ModelPick | null,
  tools: readonly AgentToolGrant[] = DEFAULT_AGENT_TOOLS,
  template: StartingTexts = builtinTexts(req),
): CreateSpec {
  return {
    name: req.title ?? req.handle.slice(1),
    ...(template.description === '' ? {} : { description: template.description }),
    instructions: template.instructions,
    ...(model === null ? {} : { model }),
    tools: tools.map((t) => ({ ...t, actions: [...t.actions] })),
  };
}

/** Stable JSON with sorted object keys, so equal specs compare equal regardless of key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Parse the Idempotency-Key header; answers 400 and returns undefined when it is invalid. */
function idempotencyKey(
  req: IncomingMessage,
  res: ServerResponse,
): { key: string | undefined } | undefined {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) return { key: undefined };
  if (typeof raw === 'string' && raw.length >= 1 && raw.length <= KEY_MAX) return { key: raw };
  const msg = `Idempotency-Key must be 1 to ${String(KEY_MAX)} characters`;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', msg);
  return undefined;
}

/** The 400 `invalid_handle` message: a reserved broadcast handle is named as such. */
function handleMessage(raw: unknown): string {
  const handle = (raw as { handle?: unknown } | null)?.handle;
  const reserved = typeof handle === 'string' && isReservedHandle(handle);
  return reserved ? HANDLE_RESERVED_MESSAGE : HANDLE_FORMAT_MESSAGE;
}

/** Validate the body; answers 400 `invalid_handle` or `invalid_body` and returns undefined. */
function parseRequest(res: ServerResponse, raw: unknown): Parsed | undefined {
  const parsed = CreateAgentRequest.safeParse(raw);
  if (parsed.success) return parsed.data;
  const { issues } = parsed.error;
  const onlyHandle = issues.every((i) => i.code === 'custom' && i.path[0] === 'handle');
  if (onlyHandle) {
    sendError(res, HTTP_BAD_REQUEST, 'invalid_handle', handleMessage(raw));
    return undefined;
  }
  sendInvalidFields(res, parsed.error);
  return undefined;
}

/**
 * The caller's COORDINATOR default model from the catalogue; null when there is none or no
 * gateway client. Answers the gateway error itself and returns undefined on failure.
 */
async function defaultModel(c: Ctx): Promise<ModelPick | null | undefined> {
  if (c.deps.models === undefined) return null;
  try {
    const { models } = await c.deps.models.listModels({ userId: c.userId });
    const hit = models.find(
      (m) => m.defaultFor.includes(TaskClass.COORDINATOR) && PROVIDERS.includes(m.provider),
    );
    return hit === undefined ? null : { provider: hit.provider, id: hit.model };
  } catch (err) {
    sendGatewayError(c.res, err);
    return undefined;
  }
}

/** Resolve the model for the spec: the validated request pair, else the COORDINATOR default. */
async function resolveModel(c: Ctx, req: Parsed): Promise<ModelPick | null | undefined> {
  const provider = req.provider ?? '';
  const model = req.model ?? '';
  if (!checkModelPair(c.res, provider, model)) return undefined;
  if (provider === '') return defaultModel(c);
  if (!(await modelAvailable(c.deps, c.userId, { provider, model }, c.res))) return undefined;
  return { provider, id: model };
}

async function readBack(
  c: Ctx,
  agentId: string,
  status: number,
  extra: object = {},
): Promise<void> {
  const { res, userId } = c;
  try {
    const agent = await c.deps.agents.getAgent({ userId, agentId });
    res.setHeader('location', `/v1/agents/${agentId}`);
    sendJson(res, status, { ...toAgentJson(agent), ...extra });
  } catch {
    sendError(res, HTTP_BAD_GATEWAY, 'agent_read_failed', READ_BACK_MESSAGE);
  }
}

function taken(c: Ctx): void {
  sendError(c.res, HTTP_CONFLICT, 'handle_taken', 'handle is already taken');
}

/**
 * The agent a handle points at when it is a live, own, non-redirected agent whose version 1 spec
 * equals `spec`; undefined otherwise. Registry NotFound/PermissionDenied mean "not a replay".
 */
async function replayTarget(c: Ctx, handle: string, spec: CreateSpec): Promise<string | undefined> {
  try {
    const r = await c.admin.resolveHandle({ handle });
    if (r.redirected) return undefined;
    const def = await c.admin.getDefinition({
      userId: c.userId,
      agentId: r.agentId,
      version: FIRST_VERSION,
    });
    const stored: unknown = JSON.parse(new TextDecoder().decode(def.specJson));
    return canonical(stored) === canonical(spec) ? r.agentId : undefined;
  } catch (err) {
    const miss =
      err instanceof ConnectError && [Code.NotFound, Code.PermissionDenied].includes(err.code);
    if (miss) return undefined;
    throw err;
  }
}

function registryFailure(res: ServerResponse, err: unknown): void {
  sendUpstreamError(res, err, 'registry_unavailable');
}

async function onAlreadyExists(
  c: Ctx,
  handle: string,
  spec: CreateSpec,
  key?: string,
): Promise<void> {
  if (key === undefined) return taken(c);
  let agentId: string | undefined;
  try {
    agentId = await replayTarget(c, handle, spec);
  } catch (err) {
    return registryFailure(c.res, err);
  }
  if (agentId === undefined) return taken(c);
  await readBack(c, agentId, HTTP_OK, await skillWarning(c, spec, agentId));
}

/**
 * After a create or a replayed create with a setup: write its skill rows (replacing the agent's
 * setup rows from the active definition); the body's warning when they failed.
 */
async function skillWarning(c: Ctx, spec: CreateSpec, agentId: string): Promise<object> {
  if (spec.setup === undefined) return {};
  const deps = { ...c.deps, agentAdmin: c.admin };
  if (!(await setupSkillsWritten(deps, c.userId, agentId))) return SKILLS_FAILED;
  await defaultDevGate(c.deps, c.userId, agentId, spec.setup.key);
  return {};
}

/**
 * Answer a create whose spec is over the action limit: a replay of the agent already made under
 * the Idempotency-Key reads it back like any replay, else 400 `too_many_actions`.
 */
async function overLimit(c: Ctx, handle: string, spec: CreateSpec, key?: string): Promise<void> {
  let agentId: string | undefined;
  try {
    if (key !== undefined) agentId = await replayTarget(c, handle, spec);
  } catch (err) {
    return registryFailure(c.res, err);
  }
  if (agentId === undefined) {
    actionsWithinLimit(spec.tools, [], c.res);
    return;
  }
  await readBack(c, agentId, HTTP_OK, await skillWarning(c, spec, agentId));
}

async function create(c: Ctx, req: Parsed, spec: CreateSpec, key?: string): Promise<void> {
  if (totalPastLimit(spec.tools, []) !== undefined) return overLimit(c, req.handle, spec, key);
  const specJson = new TextEncoder().encode(JSON.stringify(spec));
  try {
    const agent = await c.admin.createAgent({ userId: c.userId, handle: req.handle, specJson });
    await readBack(c, agent.id, HTTP_CREATED, await skillWarning(c, spec, agent.id));
  } catch (err) {
    if (!(err instanceof ConnectError)) throw err;
    if (err.code === Code.AlreadyExists) return onAlreadyExists(c, req.handle, spec, key);
    if (err.code === Code.InvalidArgument) {
      return sendError(c.res, HTTP_BAD_REQUEST, 'invalid_argument', err.rawMessage);
    }
    registryFailure(c.res, err);
  }
}

/**
 * The spec of a create: the resolved model, and the caller's tool defaults, template texts and
 * setup. Answers the failure and returns null.
 */
async function startedSpec(c: Ctx, req: Parsed): Promise<CreateSpec | null> {
  const model = await resolveModel(c, req);
  if (model === undefined) return null;
  const start = await startingPoint(c.deps, c.userId, req, c.res);
  if (start === null) return null;
  const spec = buildCreateSpec(req, model, start.tools, start.texts);
  return start.setup === undefined ? spec : { ...spec, setup: start.setup };
}

/**
 * Handle POST /v1/agents: create an agent owned by the caller, from the selected template's texts
 * and setup. A setup other than General adds its grants over the caller's tool defaults (422 with
 * the codes of PUT /v1/agents/:id/tools when they are not valid, 503 `tool_registry_unavailable`
 * without a tool registry; nothing is created) and records `spec.setup`; its skill rows are
 * written after the create, retried once, and a second failure answers 201 with
 * `warning: 'setup_skills_failed'`. A create replayed under the same Idempotency-Key writes the
 * rows again before it answers 200, with the same warning when they fail. A failed setup read
 * answers 503 `setups_unavailable`. A new spec over the agent's action limit answers 400
 * `too_many_actions` and creates nothing; a replay of an agent already made still answers 200.
 * @param deps - registry, gateway and tool registry clients, pool, flag and logger.
 * @param userId - authenticated caller (always the owner; the body cannot name one).
 * @param req - request.
 * @param res - response.
 */
export async function createAgent(
  deps: CreateAgentDeps,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const admin = deps.agentAdmin;
  if (admin === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'agent_admin_unavailable', 'agent admin unavailable');
  }
  const header = idempotencyKey(req, res);
  if (header === undefined) return;
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return;
  const parsed = parseRequest(res, raw);
  if (parsed === undefined) return;
  const c: Ctx = { deps, admin, userId, res };
  const spec = await startedSpec(c, parsed);
  if (spec !== null) await create(c, parsed, spec, header.key);
}
