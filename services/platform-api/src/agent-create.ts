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

export interface CreateSpec {
  name: string;
  description?: string;
  instructions: string;
  model?: ModelPick;
  tools: AgentToolGrant[];
  setup?: SpecSetup;
}

export interface ModelPick {
  provider: string;
  id: string;
}

type Admin = Client<typeof AgentAdmin>;
type Parsed = CreateAgentRequest;

export type CreateAgentDeps = AgentModelDeps &
  StartDeps & { pool?: pg.Pool | undefined; logger?: Logger | undefined };

interface Ctx {
  deps: CreateAgentDeps;
  admin: Admin;
  userId: string;
  res: ServerResponse;
}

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

function handleMessage(raw: unknown): string {
  const handle = (raw as { handle?: unknown } | null)?.handle;
  const reserved = typeof handle === 'string' && isReservedHandle(handle);
  return reserved ? HANDLE_RESERVED_MESSAGE : HANDLE_FORMAT_MESSAGE;
}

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

async function skillWarning(c: Ctx, spec: CreateSpec, agentId: string): Promise<object> {
  if (spec.setup === undefined) return {};
  const deps = { ...c.deps, agentAdmin: c.admin };
  if (!(await setupSkillsWritten(deps, c.userId, agentId))) return SKILLS_FAILED;
  await defaultDevGate(c.deps, c.userId, agentId, spec.setup.key);
  return {};
}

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

async function startedSpec(c: Ctx, req: Parsed): Promise<CreateSpec | null> {
  const model = await resolveModel(c, req);
  if (model === undefined) return null;
  const start = await startingPoint(c.deps, c.userId, req, c.res);
  if (start === null) return null;
  const spec = buildCreateSpec(req, model, start.tools, start.texts);
  return start.setup === undefined ? spec : { ...spec, setup: start.setup };
}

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
