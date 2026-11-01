import type { MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter } from '@connectrpc/connect';
import { isUserUlid, withUserContext } from '@magnet/db';
import { Agents } from '@magnet/guard-proto';
import type { AgentSchema, ListAgentsResponseSchema } from '@magnet/guard-proto';
import type pg from 'pg';
import { z } from 'zod';
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  effectivePageSize,
  newId,
  notFound,
  pageSchema,
  paginate,
  parseInput,
  ulidSchema,
  userIdSchema,
} from './common.js';
import { requireActive } from './definition-store.js';
import { syncFirstPartyGrants } from './first-party-grants.js';
import { claimHandle, normalizeHandle, renameHandle } from './handles.js';
import { decodeToken, encodeToken, pageSizeOf } from './runtime-paging.js';
import { parseSpec } from './spec/validate.js';

/** Agent row as stored. */
export interface AgentRow {
  id: string;
  owner_id: string;
  handle: string | null;
  status: string | null;
  active_definition_version: number | null;
}

/** Agent message init. */
export type AgentInit = MessageInitShape<typeof AgentSchema>;
type ListInit = MessageInitShape<typeof ListAgentsResponseSchema>;

const COLUMNS = 'id, owner_id, handle, status, active_definition_version';
const INITIAL_VERSION = 1;
const ARCHIVED = 'archived';
/** Hides archived agents from the runtime view unless the request opts in. */
const NOT_ARCHIVED = " AND a.status IS DISTINCT FROM 'archived'";

/**
 * Map an agent row to the wire message.
 * @param row - stored agent.
 * @returns Agent message init.
 */
export function toAgent(row: AgentRow): AgentInit {
  return {
    id: row.id,
    ownerId: row.owner_id,
    handle: row.handle ?? '',
    status: row.status ?? '',
    activeDefinitionVersion: row.active_definition_version ?? 0,
  };
}

/**
 * Load an agent (RLS-scoped), optionally locking the row.
 * @param client - scoped client.
 * @param agentId - agent id.
 * @param lock - take FOR UPDATE.
 * @returns the agent row.
 * @throws ConnectError NotFound.
 */
export async function loadAgent(
  client: pg.PoolClient,
  agentId: string,
  lock = false,
): Promise<AgentRow> {
  const sql = `SELECT ${COLUMNS} FROM registry.agent WHERE id = $1${lock ? ' FOR UPDATE' : ''}`;
  const row = (await client.query<AgentRow>(sql, [agentId])).rows[0];
  if (row === undefined) throw notFound('agent');
  return row;
}

async function requireUser(client: pg.PoolClient, userId: string): Promise<void> {
  const res = await client.query('SELECT 1 FROM registry."user" WHERE id = $1', [userId]);
  if (res.rows.length === 0) throw new ConnectError('user_unknown', Code.FailedPrecondition);
}

async function insertInitialDefinition(
  client: pg.PoolClient,
  agentId: string,
  userId: string,
  spec: unknown,
): Promise<void> {
  await client.query(
    `INSERT INTO registry.agent_definition (agent_id, version, spec, created_at, created_by, risky)
     VALUES ($1, $2, $3, now(), $4, false)`,
    [agentId, INITIAL_VERSION, JSON.stringify(spec), userId],
  );
  await client.query('UPDATE registry.agent SET active_definition_version = $2 WHERE id = $1', [
    agentId,
    INITIAL_VERSION,
  ]);
  await client.query(
    `INSERT INTO registry.deployment
       (id, agent_id, owner_id, version, kind, previous_version, eval_status, deployed_by)
     VALUES ($1, $2, $3, $4, 'deploy', NULL, 'not_required', $5)`,
    [newId(), agentId, userId, INITIAL_VERSION, userId],
  );
}

/**
 * Create an agent with its first definition inside the caller's transaction, plus the policy
 * grants for any first-party tools its allowlist names.
 * Shared by CreateAgent and ApproveAgentRequest.
 * @param client - client scoped to the owner.
 * @param input - owner, handle and raw spec bytes.
 * @param input.userId - owner.
 * @param input.handle - requested handle.
 * @param input.specJson - spec JSON bytes.
 * @returns the created agent row.
 */
export async function createAgentTx(
  client: pg.PoolClient,
  input: { userId: string; handle: string; specJson: Uint8Array },
): Promise<AgentRow> {
  const handle = normalizeHandle(input.handle);
  const spec = parseSpec(input.specJson);
  await requireUser(client, input.userId);
  const id = newId();
  await client.query('INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, $3)', [
    id,
    input.userId,
    'active',
  ]);
  await claimHandle(client, handle, id, input.userId);
  await client.query('UPDATE registry.agent SET handle = $2 WHERE id = $1', [id, handle]);
  await insertInitialDefinition(client, id, input.userId, spec);
  await syncFirstPartyGrants(client, id, input.userId, INITIAL_VERSION, null);
  // A user's first agent becomes their default; later agents never replace it.
  await client.query(
    'UPDATE registry."user" SET default_agent_id = $1 WHERE id = $2 AND default_agent_id IS NULL',
    [id, input.userId],
  );
  return loadAgent(client, id);
}

const getSchema = z.object({
  userId: userIdSchema,
  agentId: ulidSchema,
  includeArchived: z.boolean().default(false),
});
const listSchema = pageSchema.extend({
  userId: userIdSchema,
  includeArchived: z.boolean().default(false),
});
const archiveSchema = z.object({
  userId: userIdSchema,
  agentId: ulidSchema,
  expectedVersion: z.number().int().min(1),
});
const renameSchema = z.object({ userId: userIdSchema, agentId: ulidSchema, newHandle: z.string() });

/**
 * Fetch one agent. An archived agent is NotFound unless `includeArchived` is set.
 * @param client - scoped client.
 * @param req - request.
 * @returns Agent message init.
 */
export async function getAgentTx(client: pg.PoolClient, req: unknown): Promise<AgentInit> {
  const { agentId, includeArchived } = parseInput(getSchema, req);
  const agent = await loadAgent(client, agentId);
  if (agent.status === ARCHIVED && !includeArchived) throw notFound('agent');
  return toAgent(agent);
}

/**
 * Archive an agent (soft delete): status becomes 'archived' and archived_at is stamped, so the
 * agent stops receiving messages, routines and mentions. Definitions, history and the handle
 * claim are kept. Archiving an archived agent is a no-op that returns it. The user's default
 * agent cannot be archived.
 * @param client - scoped client.
 * @param req - request.
 * @returns the archived Agent message init.
 * @throws ConnectError NotFound, Aborted version_conflict, FailedPrecondition default_agent.
 */
export async function archiveAgentTx(client: pg.PoolClient, req: unknown): Promise<AgentInit> {
  const { userId, agentId, expectedVersion } = parseInput(archiveSchema, req);
  const agent = await loadAgent(client, agentId, true);
  if (agent.status === ARCHIVED) return toAgent(agent);
  requireActive(agent.active_definition_version, expectedVersion);
  const user = await client.query<{ default_agent_id: string | null }>(
    'SELECT default_agent_id FROM registry."user" WHERE id = $1 FOR UPDATE',
    [userId],
  );
  if (user.rows[0]?.default_agent_id === agentId) {
    throw new ConnectError('default_agent', Code.FailedPrecondition);
  }
  await client.query('UPDATE registry.agent SET status = $2, archived_at = now() WHERE id = $1', [
    agentId,
    ARCHIVED,
  ]);
  return toAgent(await loadAgent(client, agentId));
}

/**
 * List the user's agents, paginated by id. Archived agents are left out unless `includeArchived`.
 * @param client - scoped client.
 * @param req - request.
 * @returns ListAgentsResponse init.
 */
export async function listAgentsTx(client: pg.PoolClient, req: unknown): Promise<ListInit> {
  const { userId, pageSize, pageToken, includeArchived } = parseInput(listSchema, req);
  const size = effectivePageSize(pageSize);
  const res = await client.query<AgentRow>(
    `SELECT ${COLUMNS} FROM registry.agent WHERE owner_id = $1 AND id > $2
       AND ($4::boolean OR status IS DISTINCT FROM 'archived') ORDER BY id LIMIT $3`,
    [userId, pageToken, size + 1, includeArchived],
  );
  const { page, next } = paginate(res.rows, size);
  return { agents: page.map(toAgent), nextPageToken: next };
}

/**
 * Rename an agent's handle (old handle redirects for 30 days).
 * @param client - scoped client.
 * @param req - request.
 * @returns Agent message init.
 */
export async function renameHandleTx(client: pg.PoolClient, req: unknown): Promise<AgentInit> {
  const { agentId, newHandle } = parseInput(renameSchema, req);
  const agent = await loadAgent(client, agentId, true);
  await renameHandle(client, agent, newHandle);
  return toAgent(await loadAgent(client, agentId));
}

// platform.v1 Agents: the runtime view (definition fields joined in), paged by handle.
// DEFAULT_PAGE_SIZE/MAX_PAGE_SIZE (50/100) are shared with AgentAdmin via common.ts.
export { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE };

interface RuntimeAgentRow {
  id: string;
  handle: string | null;
  status: string | null;
  definition_version: number | null;
  instructions: string | null;
  model_class: string | null;
  model_provider: string | null;
  model_id: string | null;
  name: string | null;
  description: string | null;
  tools: ToolSpecRow[] | null;
  can_delegate_to: string[] | null;
}

interface ToolSpecRow {
  tool_id?: unknown;
  version?: unknown;
  actions?: unknown;
}

interface ToolRef {
  toolId: string;
  version: number;
  actions: string[];
}

function toToolRefs(tools: ToolSpecRow[] | null): ToolRef[] {
  if (!Array.isArray(tools)) return [];
  return tools.map((t) => ({
    toolId: typeof t.tool_id === 'string' ? t.tool_id : '',
    version: typeof t.version === 'number' ? t.version : 0,
    actions: Array.isArray(t.actions)
      ? t.actions.filter((a): a is string => typeof a === 'string')
      : [],
  }));
}

const SELECT_AGENT = `SELECT a.id, a.handle, a.status,
  d.version AS definition_version,
  d.spec->>'instructions' AS instructions, d.spec->>'model_class' AS model_class,
  d.spec->'model'->>'provider' AS model_provider, d.spec->'model'->>'id' AS model_id,
  d.spec->>'name' AS name, d.spec->>'description' AS description,
  CASE WHEN jsonb_typeof(d.spec->'tools') = 'array' THEN d.spec->'tools' ELSE '[]'::jsonb END AS tools,
  CASE WHEN jsonb_typeof(d.spec->'collaboration'->'can_delegate_to') = 'array'
    THEN ARRAY(SELECT jsonb_array_elements_text(d.spec->'collaboration'->'can_delegate_to'))
    ELSE ARRAY[]::text[] END AS can_delegate_to
  FROM registry.agent a
  LEFT JOIN registry.agent_definition d
    ON d.agent_id = a.id AND d.version = a.active_definition_version`;
/** GetAgent variant: $3 pins the definition version (0 keeps the active one). */
const SELECT_AGENT_PINNED = SELECT_AGENT.replace(
  'd.version = a.active_definition_version',
  'd.version = COALESCE(NULLIF($3::int, 0), a.active_definition_version)',
);

function requireUlid(value: string, name: string): void {
  if (!ulidSchema.safeParse(value).success) {
    throw new ConnectError(`${name} must be a ULID`, Code.InvalidArgument);
  }
}

function requireUserId(value: string): void {
  if (!isUserUlid(value)) {
    throw new ConnectError('userId must be a user ULID', Code.InvalidArgument);
  }
}

function toRuntimeAgent(row: RuntimeAgentRow) {
  return {
    id: row.id,
    handle: row.handle ?? '',
    status: row.status ?? '',
    definitionVersion: row.definition_version === null ? '' : String(row.definition_version),
    instructions: row.instructions ?? '',
    modelClass: row.model_class ?? '',
    modelProvider: row.model_provider ?? '',
    modelId: row.model_id ?? '',
    name: row.name ?? '',
    description: row.description ?? '',
    tools: toToolRefs(row.tools),
    canDelegateTo: row.can_delegate_to ?? [],
  };
}

async function one(
  pool: pg.Pool,
  userId: string,
  where: string,
  params: unknown[],
  includeArchived = false,
  select = SELECT_AGENT,
): Promise<ReturnType<typeof toRuntimeAgent>> {
  const filter = includeArchived ? '' : NOT_ARCHIVED;
  const res = await withUserContext(pool, userId, (c) =>
    c.query<RuntimeAgentRow>(`${select} WHERE ${where}${filter}`, params),
  );
  const row = res.rows[0];
  if (row === undefined) throw new ConnectError('agent not found', Code.NotFound);
  return toRuntimeAgent(row);
}

async function list(
  pool: pg.Pool,
  req: { userId: string; pageSize: number; pageToken: string; includeArchived: boolean },
): Promise<{ agents: ReturnType<typeof toRuntimeAgent>[]; nextPageToken: string }> {
  requireUserId(req.userId);
  const size = pageSizeOf(req.pageSize);
  const after = decodeToken(req.pageToken);
  const res = await withUserContext(pool, req.userId, (c) =>
    c.query<RuntimeAgentRow>(
      `${SELECT_AGENT} WHERE a.owner_id = $1 AND a.handle > $2
         AND ($4::boolean OR a.status IS DISTINCT FROM 'archived') ORDER BY a.handle LIMIT $3`,
      [req.userId, after, size + 1, req.includeArchived],
    ),
  );
  const page = res.rows.slice(0, size);
  const last = page[page.length - 1];
  const more = res.rows.length > size && last?.handle != null;
  return {
    agents: page.map(toRuntimeAgent),
    nextPageToken: more ? encodeToken(last.handle ?? '') : '',
  };
}

function getOne(
  pool: pg.Pool,
  req: { userId: string; agentId: string; includeArchived: boolean; definitionVersion: number },
): Promise<ReturnType<typeof toRuntimeAgent>> {
  requireUserId(req.userId);
  requireUlid(req.agentId, 'agentId');
  // A pinned version that has no definition row is NotFound; 0 keeps the active-version view.
  const where = 'a.id = $1 AND a.owner_id = $2 AND ($3::int = 0 OR d.version IS NOT NULL)';
  const params = [req.agentId, req.userId, req.definitionVersion];
  return one(pool, req.userId, where, params, req.includeArchived, SELECT_AGENT_PINNED);
}

/**
 * Register the Agents service on a Connect router.
 * @param router - router to register on.
 * @param pool - pg pool backing the handlers (all reads RLS-scoped per user).
 */
export function registerAgents(router: ConnectRouter, pool: pg.Pool): void {
  router.service(Agents, {
    listAgents: (req) => list(pool, req),
    getAgent: (req) => getOne(pool, req),
    resolveHandle(req) {
      requireUserId(req.userId);
      if (req.handle === '') throw new ConnectError('handle is required', Code.InvalidArgument);
      return one(pool, req.userId, 'a.handle = $1 AND a.owner_id = $2', [req.handle, req.userId]);
    },
    getDefaultAgent(req) {
      requireUserId(req.userId);
      return one(
        pool,
        req.userId,
        `a.owner_id = $1 AND a.id = (SELECT u.default_agent_id FROM registry."user" u WHERE u.id = $1)`,
        [req.userId],
      );
    },
  });
}
