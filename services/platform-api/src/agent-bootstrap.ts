import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  FIRST_AGENT_HANDLE_SUFFIX,
  FIRST_AGENT_TITLE,
  buildDefaultAgentSpec,
} from '@magnet/api-contract/agent-defaults';
import { withUserContext } from '@magnet/db';
import { TaskClass } from '@magnet/guard-proto';
import type { AgentAdmin, Agents, ModelGateway } from '@magnet/guard-proto';
import type { AgentToolGrant } from '@magnet/api-contract';
import { sendError, sendJson } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type { ServerResponse } from 'node:http';
import type pg from 'pg';
import { PROVIDERS } from './agent-model.js';
import { actionsWithinLimit, totalPastLimit } from './agent-tools.js';
import { readTemplate } from './agent-templates-store.js';
import type { ModelPick } from './agent-create.js';
import { clientToolGrants } from './tool-defaults.js';

/** Dependencies of the first-agent bootstrap. */
export interface BootstrapDeps {
  pool: pg.Pool;
  agents: Client<typeof Agents>;
  /** Registry AgentAdmin client; without it the bootstrap is unavailable and does nothing. */
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
  /** ModelGateway client for the catalogue default model; the agent has no model pin without it. */
  models?: Client<typeof ModelGateway> | undefined;
  /** Receives one warning when a bootstrap fails; without it the failure is still answered. */
  logger?: Logger | undefined;
}

/**
 * What the bootstrap did for a user.
 * - `created`: the user's first agent was created now; `agentId` is its id.
 * - `done`: nothing to do (already bootstrapped, or the user already had agents).
 * - `unavailable`: the registry admin client is not configured.
 * - `failed`: a step failed; the marker was not written, so a later call retries.
 */
export type BootstrapStatus = 'created' | 'done' | 'unavailable' | 'failed';

/** Result of {@link ensureFirstAgent}. */
export interface BootstrapOutcome {
  status: BootstrapStatus;
  /** The new agent's id when `status` is `created`, else null. */
  agentId: string | null;
  /** The starting tools, when the bootstrap `failed` because they are over the action limit. */
  overLimit?: AgentToolGrant[];
}

/** The first agent's starting tools are over the action limit, so nothing was created. */
class StartingToolsOverLimit extends Error {
  override readonly name = 'StartingToolsOverLimit';
  constructor(readonly tools: AgentToolGrant[]) {
    super('starting tools are over the action limit');
  }
}

/** Retry path of the first-agent bootstrap (the web app's Try again). */
export const BOOTSTRAP_PATH = '/v1/agents:bootstrap';
const HTTP_OK = 200;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const FIRST_FALLBACK_N = 2;
/** Deadline of each registry call made while the per-user lock is held, in milliseconds. */
const REGISTRY_TIMEOUT_MS = 4000;
/** Deadline of the model catalogue lookup, in milliseconds. */
const MODELS_TIMEOUT_MS = 1500;
/** Longest handle the create API accepts. */
const HANDLE_MAX = 32;
/** How many handle variants are tried before giving up. */
const HANDLE_ATTEMPTS = 6;
const FALLBACK_BASE = 'user';
/** Key of the built-in template the first agent is made from. */
const ASSISTANT_TEMPLATE = 'assistant';

const MARKER_SQL = 'SELECT 1 FROM runtime.agent_bootstrap WHERE user_id = $1';
const INSERT_MARKER_SQL = `INSERT INTO runtime.agent_bootstrap (user_id, agent_id)
  VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING`;
const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

/**
 * The handle candidates for a username: `<name>-agent`, then `<name>-agent-2`, and so on. The
 * name is lowercased, reduced to letters, digits and hyphens, and cut so every candidate fits.
 * @param username - the caller's username.
 * @returns candidates in the order to try them (bare handles, no `@`).
 */
export function handleCandidates(username: string): string[] {
  const room = HANDLE_MAX - `-${FIRST_AGENT_HANDLE_SUFFIX}-${String(HANDLE_ATTEMPTS)}`.length;
  const cleaned = username
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .slice(0, room)
    .replace(/^-+|-+$/g, '');
  const base = cleaned === '' ? FALLBACK_BASE : cleaned;
  const first = `${base}-${FIRST_AGENT_HANDLE_SUFFIX}`;
  const numbered = Array.from(
    { length: HANDLE_ATTEMPTS - 1 },
    (_, i) => `${first}-${String(i + FIRST_FALLBACK_N)}`,
  );
  return [first, ...numbered];
}

/** The caller's COORDINATOR default model from the catalogue; null when unknown (never throws). */
async function catalogueDefault(deps: BootstrapDeps, userId: string): Promise<ModelPick | null> {
  if (deps.models === undefined) return null;
  try {
    const opts = { timeoutMs: MODELS_TIMEOUT_MS };
    const { models } = await deps.models.listModels({ userId }, opts);
    const hit = models.find(
      (m) => m.defaultFor.includes(TaskClass.COORDINATOR) && PROVIDERS.includes(m.provider),
    );
    return hit === undefined ? null : { provider: hit.provider, id: hit.model };
  } catch {
    return null;
  }
}

/**
 * The Assistant's encoded spec: the user's effective `assistant` template (their override, else
 * the built-in title and default instructions), catalogue model, the user's tool defaults. The
 * template and tool defaults are read on `client`, the locked transaction's connection, so the
 * bootstrap never holds one pool connection while waiting for a second.
 * @throws StartingToolsOverLimit when the tool defaults are over the action limit.
 */
async function assistantSpecJson(
  deps: BootstrapDeps,
  user: { userId: string; username: string },
  client: pg.PoolClient,
): Promise<Uint8Array> {
  const model = await catalogueDefault(deps, user.userId);
  const template = await readTemplate(client, ASSISTANT_TEMPLATE);
  const tools = await clientToolGrants(client);
  if (totalPastLimit(tools, []) !== undefined) throw new StartingToolsOverLimit(tools);
  const spec = {
    ...buildDefaultAgentSpec({
      name: template?.title ?? FIRST_AGENT_TITLE,
      instructions: template?.instructions,
      description: template?.description,
      ...(model === null ? {} : { model }),
    }),
    tools,
  };
  return new TextEncoder().encode(JSON.stringify(spec));
}

/**
 * Create the Assistant under the first free handle.
 * @param client - the locked transaction's client (runs under the user's RLS context).
 * @returns the new agent id.
 * @throws ConnectError when the registry fails or every candidate handle is taken.
 */
async function createAssistant(
  deps: BootstrapDeps,
  admin: Client<typeof AgentAdmin>,
  user: { userId: string; username: string },
  client: pg.PoolClient,
): Promise<string> {
  const specJson = await assistantSpecJson(deps, user, client);
  for (const candidate of handleCandidates(user.username)) {
    try {
      const created = await admin.createAgent(
        { userId: user.userId, handle: `@${candidate}`, specJson },
        { timeoutMs: REGISTRY_TIMEOUT_MS },
      );
      return created.id;
    } catch (err) {
      if (!(err instanceof ConnectError) || err.code !== Code.AlreadyExists) throw err;
    }
  }
  throw new ConnectError('no free handle for the first agent', Code.AlreadyExists);
}

async function hasMarker(pool: pg.Pool, userId: string): Promise<boolean> {
  const res = await withUserContext(pool, userId, (c) => c.query(MARKER_SQL, [userId]));
  return (res.rowCount ?? 0) > 0;
}

/**
 * The locked part: under a per-user transaction lock, create the Assistant when the user has no
 * agents and no marker, and record the marker in the same transaction. A throw rolls the marker
 * back, so the next call retries.
 */
async function bootstrapLocked(
  deps: BootstrapDeps,
  admin: Client<typeof AgentAdmin>,
  user: { userId: string; username: string },
): Promise<BootstrapOutcome> {
  const { userId } = user;
  return withUserContext(deps.pool, userId, async (c) => {
    await c.query(LOCK_SQL, [`agent_bootstrap:${userId}`]);
    const marked = await c.query(MARKER_SQL, [userId]);
    if ((marked.rowCount ?? 0) > 0) return { status: 'done', agentId: null };
    const page = await deps.agents.listAgents(
      { userId, pageSize: 1, pageToken: '' },
      { timeoutMs: REGISTRY_TIMEOUT_MS },
    );
    if (page.agents.length > 0) {
      await c.query(INSERT_MARKER_SQL, [userId, null]);
      return { status: 'done', agentId: null };
    }
    const agentId = await createAssistant(deps, admin, user, c);
    await c.query(INSERT_MARKER_SQL, [userId, agentId]);
    return { status: 'created', agentId };
  });
}

/**
 * The loggable fields of a caught error: its class name and its code (a Postgres SQLSTATE or a
 * Connect code). Never the message, stack or SQL, which can carry user content.
 * @param err - the caught value.
 * @returns `errName` and `errCode`; `errCode` is null when the error has no string or number code.
 */
function errorFields(err: unknown): { errName: string; errCode: string | number | null } {
  const errName = err instanceof Error ? err.name : typeof err;
  const code = (err as { code?: unknown } | null)?.code;
  const errCode = typeof code === 'string' || typeof code === 'number' ? code : null;
  return { errName, errCode };
}

/**
 * Make sure a user's first agent exists: a user with no agents and no bootstrap marker gets an
 * Assistant (handle `<username>-agent`, the user's effective `assistant` template, the
 * catalogue's COORDINATOR default model), which the registry also makes their default agent.
 * Concurrent calls for one user are serialized by a transaction-scoped advisory lock, so exactly
 * one agent is created.
 * The marker survives deleting every agent, so the Assistant is never created twice. Never
 * throws: a failure answers `failed`.
 * @param deps - pool and registry/gateway clients.
 * @param user - the caller's id and username.
 */
export async function ensureFirstAgent(
  deps: BootstrapDeps,
  user: { userId: string; username: string },
): Promise<BootstrapOutcome> {
  const admin = deps.agentAdmin;
  if (admin === undefined) return { status: 'unavailable', agentId: null };
  try {
    if (await hasMarker(deps.pool, user.userId)) return { status: 'done', agentId: null };
    return await bootstrapLocked(deps, admin, user);
  } catch (err) {
    deps.logger?.warn(
      { event: 'agent_bootstrap.failed', ...errorFields(err) },
      'first-agent bootstrap failed',
    );
    const over = err instanceof StartingToolsOverLimit ? { overLimit: err.tools } : {};
    return { status: 'failed', agentId: null, ...over };
  }
}

/**
 * Answer POST /v1/agents:bootstrap: run the first-agent bootstrap again (the web app's Try
 * again). Idempotent and marker-respecting: `{status, agentId}` with status `created` or `done`;
 * 503 when the registry admin client is absent, 400 `too_many_actions` when the starting tools
 * are over the action limit, 502 when the bootstrap failed otherwise.
 * @param deps - pool and registry/gateway clients.
 * @param user - the authenticated caller.
 * @param res - response.
 */
export async function handleBootstrap(
  deps: BootstrapDeps,
  user: { userId: string; username: string },
  res: ServerResponse,
): Promise<void> {
  const out = await ensureFirstAgent(deps, user);
  if (out.status === 'unavailable') {
    return sendError(res, HTTP_UNAVAILABLE, 'agent_admin_unavailable', 'agent admin unavailable');
  }
  if (out.overLimit !== undefined) {
    actionsWithinLimit(out.overLimit, [], res);
    return;
  }
  if (out.status === 'failed') {
    return sendError(res, HTTP_BAD_GATEWAY, 'bootstrap_failed', 'could not set up your assistant');
  }
  sendJson(res, HTTP_OK, out);
}
