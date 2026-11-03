import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { CreateAgentRequest, DEFAULT_AGENT_TOOLS, isReservedHandle } from '@magnet/api-contract';
import { DEFAULT_INSTRUCTIONS } from '@magnet/api-contract/agent-defaults';
import { builtinAgentTemplate } from '@magnet/api-contract/agent-templates';
import type { AgentToolGrant } from '@magnet/api-contract';
import { TaskClass } from '@magnet/guard-proto';
import type { AgentAdmin } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import {
  PROVIDERS,
  checkModelPair,
  modelAvailable,
  sendGatewayError,
  toAgentJson,
} from './agent-model.js';
import type { AgentModelDeps } from './agent-model.js';
import { userTemplate } from './agent-templates-store.js';
import { userToolGrants } from './tool-defaults.js';
import { sendUpstreamError } from './upstream-errors.js';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 4096;
const KEY_MAX = 128;
const FIRST_VERSION = 1;
const READ_BACK_MESSAGE = 'agent created; re-read it with GET /v1/agents/:id';
const HANDLE_FORMAT_MESSAGE = 'handle must be 3-32 letters, digits or -';
const HANDLE_RESERVED_MESSAGE = 'handle is reserved';

/** The texts a new agent starts from: a template's description and instructions. */
export interface StartingTexts {
  description: string;
  instructions: string;
}

/** The blank start of role `custom`: no description, the registry's default instructions. */
const BLANK_START: StartingTexts = { description: '', instructions: DEFAULT_INSTRUCTIONS };

/** The agent definition spec a request builds (validated again by the registry). */
export interface CreateSpec {
  name: string;
  description?: string;
  instructions: string;
  model?: ModelPick;
  tools: AgentToolGrant[];
}

/** The provider and model id recorded in a spec. */
export interface ModelPick {
  provider: string;
  id: string;
}

type Admin = Client<typeof AgentAdmin>;
type Parsed = CreateAgentRequest;

/** {@link AgentModelDeps} plus the pool the caller's tool preferences are read from. */
export type CreateAgentDeps = AgentModelDeps & { pool?: pg.Pool | undefined };

interface Ctx {
  deps: AgentModelDeps;
  admin: Admin;
  userId: string;
  res: ServerResponse;
}

/**
 * The template key a request selects: `template`, else its role (a built-in key); undefined for
 * role `custom`, the blank start.
 * @param req - parsed request.
 */
function selectedTemplateKey(req: Parsed): string | undefined {
  if (req.template !== undefined) return req.template;
  return req.role === 'custom' ? undefined : req.role;
}

/** The built-in texts of the request's selection (no user overrides); blank for anything else. */
function builtinTexts(req: Parsed): StartingTexts {
  const key = selectedTemplateKey(req);
  return (key === undefined ? undefined : builtinAgentTemplate(key)) ?? BLANK_START;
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

async function readBody(req: IncomingMessage): Promise<unknown> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    return undefined;
  }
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
  const fields = [...new Set(issues.flatMap((i) => i.path.map(String)))];
  const detail = fields.length > 0 ? fields.join(', ') : 'body';
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', `invalid fields: ${detail}`);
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

async function readBack(c: Ctx, agentId: string, status: number): Promise<void> {
  const { res, userId } = c;
  try {
    const agent = await c.deps.agents.getAgent({ userId, agentId });
    res.setHeader('location', `/v1/agents/${agentId}`);
    sendJson(res, status, toAgentJson(agent));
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
  await readBack(c, agentId, HTTP_OK);
}

async function create(c: Ctx, req: Parsed, spec: CreateSpec, key?: string): Promise<void> {
  const specJson = new TextEncoder().encode(JSON.stringify(spec));
  try {
    const agent = await c.admin.createAgent({ userId: c.userId, handle: req.handle, specJson });
    await readBack(c, agent.id, HTTP_CREATED);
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
 * The caller's new-agent tool grants: undefined (DEFAULT_AGENT_TOOLS) without a pool. Answers a
 * failed preferences read like the module's other upstream failures (502, or 503 with
 * Retry-After) and returns null.
 */
async function startingTools(
  deps: CreateAgentDeps,
  userId: string,
  res: ServerResponse,
): Promise<AgentToolGrant[] | undefined | null> {
  if (deps.pool === undefined) return undefined;
  try {
    return await userToolGrants(deps.pool, userId);
  } catch (err) {
    sendUpstreamError(res, err, 'tool_defaults_unavailable');
    return null;
  }
}

function unknownTemplate(res: ServerResponse): null {
  sendError(res, HTTP_NOT_FOUND, 'unknown_template', 'unknown agent template');
  return null;
}

/** The caller's effective texts for a selected template key, read from the pool. */
async function storedTexts(
  pool: pg.Pool,
  userId: string,
  key: string,
  res: ServerResponse,
): Promise<StartingTexts | null> {
  try {
    return (await userTemplate(pool, userId, key)) ?? unknownTemplate(res);
  } catch (err) {
    sendUpstreamError(res, err, 'agent_templates_unavailable');
    return null;
  }
}

/**
 * The texts the new agent starts from: the caller's effective template (their override of a
 * built-in, the built-in default, or one of their custom templates), or the blank start for role
 * `custom`. Without a pool only built-in defaults resolve. Answers 404 `unknown_template` for a
 * key the caller does not have, or the upstream error when the templates cannot be read, and
 * returns null.
 */
async function startingTexts(
  deps: CreateAgentDeps,
  userId: string,
  req: Parsed,
  res: ServerResponse,
): Promise<StartingTexts | null> {
  const key = selectedTemplateKey(req);
  if (key === undefined) return BLANK_START;
  if (deps.pool !== undefined) return storedTexts(deps.pool, userId, key, res);
  return builtinAgentTemplate(key) ?? unknownTemplate(res);
}

/**
 * Handle POST /v1/agents: create an agent owned by the caller.
 * @param deps - registry and gateway clients.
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
  const parsed = parseRequest(res, await readBody(req));
  if (parsed === undefined) return;
  const c: Ctx = { deps, admin, userId, res };
  const model = await resolveModel(c, parsed);
  if (model === undefined) return;
  const tools = await startingTools(deps, userId, res);
  if (tools === null) return;
  const template = await startingTexts(deps, userId, parsed, res);
  if (template === null) return;
  await create(c, parsed, buildCreateSpec(parsed, model, tools, template), header.key);
}
