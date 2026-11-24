import type { MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import type { McpServerSchema } from '@magnet/guard-proto';
import type pg from 'pg';
import { z } from 'zod';
import { TOOL_VERSION_COLUMNS, TOOL_VERSION_FROM, toToolVersion } from './admin-common.js';
import type { ToolVersionRow } from './admin-common.js';
import type { McpToolInfo } from './mcp-introspector.js';

const REVOKED = 'revoked';

const toolSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputSchema: z.unknown().optional(),
});

const pinnedSchema = z.object({
  credentialHandle: z.string(),
  tools: z.array(toolSchema),
  pending: z.object({ schemaHash: z.string(), tools: z.array(toolSchema) }).optional(),
});

/** Contents of tools.mcp_server.pinned_tools: pinned tools plus a not-yet-approved change. */
export interface Pinned {
  credentialHandle: string;
  tools: McpToolInfo[];
  pending?: { schemaHash: string; tools: McpToolInfo[] };
}

/** Row of tools.mcp_server. */
export interface ServerRow {
  id: string;
  url: string;
  auth_method: string | null;
  pinned_tools: unknown;
  status: string | null;
  schema_hash: string | null;
  approval_status: string;
  prefix: string | null;
  listed_id: string | null;
}

const SERVER_COLUMNS =
  'id, url, auth_method, pinned_tools, status, schema_hash, approval_status, prefix, listed_id';

/** Unique index allowing one active server per owner and prefix. */
const ACTIVE_PREFIX_INDEX = 'mcp_server_active_prefix_key';

/** Parse stored pinned_tools; corrupt data yields an empty pin. */
export function parsePinned(raw: unknown): Pinned {
  const parsed = pinnedSchema.safeParse(raw);
  if (!parsed.success) return { credentialHandle: '', tools: [] };
  const norm = (t: z.infer<typeof toolSchema>): McpToolInfo => ({
    ...t,
    inputSchema: t.inputSchema ?? {},
  });
  const { pending } = parsed.data;
  return {
    credentialHandle: parsed.data.credentialHandle,
    tools: parsed.data.tools.map(norm),
    ...(pending === undefined
      ? {}
      : { pending: { schemaHash: pending.schemaHash, tools: pending.tools.map(norm) } }),
  };
}

/** Load a server under RLS; `lock` takes a row lock for update. */
export async function loadServer(
  c: pg.PoolClient,
  serverId: string,
  lock = false,
): Promise<ServerRow | undefined> {
  const res = await c.query<ServerRow>(
    `SELECT ${SERVER_COLUMNS} FROM tools.mcp_server WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [serverId],
  );
  return res.rows[0];
}

/** Load one of the owner's servers; owner scoping is in the SQL on top of RLS. */
export async function loadOwnServer(
  c: pg.PoolClient,
  ownerId: string,
  serverId: string,
  lock = false,
): Promise<ServerRow | undefined> {
  const res = await c.query<ServerRow>(
    `SELECT ${SERVER_COLUMNS} FROM tools.mcp_server WHERE id = $1 AND owner_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [serverId, ownerId],
  );
  return res.rows[0];
}

/**
 * Server bound to one of the user's connections.
 * @returns undefined when the user has no such connection, null when it is bound to no server.
 */
export async function serverOfConnection(
  c: pg.PoolClient,
  userId: string,
  connectionId: string,
): Promise<string | null | undefined> {
  const res = await c.query<{ mcp_server_id: string | null }>(
    'SELECT mcp_server_id FROM tools.oauth_connection WHERE id = $1 AND user_id = $2',
    [connectionId, userId],
  );
  return res.rows[0]?.mcp_server_id;
}

/** A freshly pinned server. */
export interface NewServer {
  id: string;
  userId: string;
  url: string;
  authMethod: string;
  prefix: string;
  credentialHandle: string;
  pinned: Pinned;
  hash: string;
}

/**
 * Insert a freshly pinned, approved server; name stays NULL.
 * @throws ConnectError AlreadyExists 'prefix_in_use' when the owner has an active server with the prefix.
 */
export async function insertServer(c: pg.PoolClient, s: NewServer): Promise<void> {
  try {
    await c.query(
      `INSERT INTO tools.mcp_server (id, owner_id, url, auth_method, prefix, credential_handle,
         pinned_tools, status, schema_hash, approval_status, pinned_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, 'approved', now())`,
      [s.id, s.userId, s.url, s.authMethod, s.prefix, s.credentialHandle, s.pinned, s.hash],
    );
  } catch (e) {
    if ((e as { constraint?: unknown }).constraint === ACTIVE_PREFIX_INDEX) {
      throw new ConnectError('prefix_in_use', Code.AlreadyExists);
    }
    throw e;
  }
}

/**
 * Record a refresh: replace pinned_tools (the approved pin plus any pending change), set
 * approval_status to 'pending_reapproval' when a change is pending, else 'approved', and stamp
 * last_refreshed_at; the approved schema_hash is left as it is.
 */
export async function saveRefreshed(c: pg.PoolClient, id: string, pinned: Pinned): Promise<void> {
  const approval = pinned.pending === undefined ? 'approved' : 'pending_reapproval';
  await c.query(
    `UPDATE tools.mcp_server SET pinned_tools = $2, approval_status = $3, last_refreshed_at = now()
     WHERE id = $1`,
    [id, pinned, approval],
  );
}

/** An approved or paused version of one of a server's tools. */
export interface LiveVersionRow {
  tool_id: string;
  version: number;
  status: string;
  schema: unknown;
}

/** Raw MCP tool name a stored version was pinned for (`schema.mcp_tool`), if it has one. */
export function mcpToolOf(schema: unknown): string | undefined {
  const parsed = z.object({ mcp_tool: z.string().min(1) }).safeParse(schema);
  return parsed.success ? parsed.data.mcp_tool : undefined;
}

/** Raw tool name each stored tool id was minted for; ids that are not MCP-pinned are left out. */
export function ownersOf(
  rows: readonly { tool_id: string; schema: unknown }[],
): Map<string, string> {
  const owners = new Map<string, string>();
  for (const r of rows) {
    const name = mcpToolOf(r.schema);
    if (name !== undefined) owners.set(r.tool_id, name);
  }
  return owners;
}

/** Every approved or paused version of the server's tools. */
export async function liveVersions(c: pg.PoolClient, serverId: string): Promise<LiveVersionRow[]> {
  const res = await c.query<LiveVersionRow>(
    `SELECT v.tool_id, v.version, v.status, v.schema ${TOOL_VERSION_FROM}
     WHERE t.mcp_server_id = $1 AND v.status IN ('approved', 'paused')`,
    [serverId],
  );
  return res.rows;
}

/** Set the status of one tool version. */
export async function setVersionStatus(
  c: pg.PoolClient,
  row: Pick<LiveVersionRow, 'tool_id' | 'version'>,
  status: string,
): Promise<void> {
  await c.query('UPDATE tools.tool_version SET status = $3 WHERE tool_id = $1 AND version = $2', [
    row.tool_id,
    row.version,
    status,
  ]);
}

/** Revoke every version of the given tools. */
export async function revokeTools(c: pg.PoolClient, toolIds: readonly string[]): Promise<void> {
  if (toolIds.length === 0) return;
  await c.query(
    "UPDATE tools.tool_version SET status = 'revoked' WHERE tool_id = ANY($1) AND status <> 'revoked'",
    [toolIds],
  );
}

/** Revoke every live version pinned for one of the raw tool names (whatever id it carries). */
export async function revokeByName(
  c: pg.PoolClient,
  serverId: string,
  names: readonly string[],
): Promise<void> {
  const live = await liveVersions(c, serverId);
  await revokeTools(
    c,
    live.filter((r) => names.includes(mcpToolOf(r.schema) ?? '')).map((r) => r.tool_id),
  );
}

/** Ids of the tools whose latest version is revoked. */
export function revokedIds(latest: readonly ToolVersionRow[]): Set<string> {
  return new Set(latest.filter((r) => r.status === REVOKED).map((r) => r.tool_id));
}

/** Record an approved pin: new hash, tools and pinned_at. */
export async function saveApproved(
  c: pg.PoolClient,
  id: string,
  pinned: Pinned,
  hash: string,
): Promise<void> {
  await c.query(
    `UPDATE tools.mcp_server SET pinned_tools = $2, schema_hash = $3,
       approval_status = 'approved', pinned_at = now() WHERE id = $1`,
    [id, pinned, hash],
  );
}

/**
 * Revoke one of the owner's servers (freeing its prefix) and every version of its tools.
 * @returns the sorted ids of tools with a version newly revoked, or undefined when the owner has no such server.
 */
export async function revokeServer(
  c: pg.PoolClient,
  ownerId: string,
  serverId: string,
): Promise<string[] | undefined> {
  const server = await c.query(
    "UPDATE tools.mcp_server SET status = 'revoked' WHERE id = $1 AND owner_id = $2 RETURNING id",
    [serverId, ownerId],
  );
  if (server.rowCount === 0) return undefined;
  const res = await c.query<{ tool_id: string }>(
    `UPDATE tools.tool_version SET status = 'revoked'
     WHERE status <> 'revoked' AND tool_id IN
       (SELECT id FROM tools.tool WHERE mcp_server_id = $1 AND owner_id = $2)
     RETURNING tool_id`,
    [serverId, ownerId],
  );
  return [...new Set(res.rows.map((r) => r.tool_id))].sort();
}

/** Latest version of every tool bound to the server. */
export async function latestVersions(
  c: pg.PoolClient,
  serverId: string,
): Promise<ToolVersionRow[]> {
  const res = await c.query<ToolVersionRow>(
    `SELECT DISTINCT ON (v.tool_id) ${TOOL_VERSION_COLUMNS} ${TOOL_VERSION_FROM}
     WHERE t.mcp_server_id = $1 ORDER BY v.tool_id, v.version DESC`,
    [serverId],
  );
  return res.rows;
}

/** Parameters for a new MCP tool version. */
export interface McpVersionInput {
  serverId: string;
  userId: string;
  toolId: string;
  name: string;
  description: string;
  version: number;
  schema: Record<string, unknown>;
  classes: Readonly<Record<string, string>>;
}

/**
 * Insert an approved MCP tool version (creating the tool row for version 1), with
 * redteam_status 'not_required'.
 */
export async function insertMcpVersion(c: pg.PoolClient, v: McpVersionInput): Promise<void> {
  if (v.version === 1) {
    await c.query(
      "INSERT INTO tools.tool (id, owner_id, kind, name, mcp_server_id) VALUES ($1, $2, 'mcp', $3, $4)",
      [v.toolId, v.userId, v.name, v.serverId],
    );
  }
  await c.query(
    `INSERT INTO tools.tool_version
       (tool_id, version, user_id, schema, risk_classes, description, lint_status, redteam_status, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'passed', 'not_required', 'approved')`,
    [v.toolId, v.version, v.userId, v.schema, v.classes, v.description],
  );
}

/** Build the McpServer response. */
export async function serverView(
  c: pg.PoolClient,
  row: ServerRow,
): Promise<MessageInitShape<typeof McpServerSchema>> {
  const tools = await latestVersions(c, row.id);
  return {
    id: row.id,
    url: row.url,
    status: row.status ?? '',
    approvalStatus: row.approval_status,
    schemaHash: row.schema_hash ?? '',
    tools: tools.map(toToolVersion),
  };
}

/** An own, non-revoked server with the latest version of each of its tools. */
export interface ListedServer {
  id: string;
  name: string | null;
  url: string;
  prefix: string | null;
  credential_handle: string | null;
  schema_hash: string | null;
  listed_id: string | null;
  tools: ToolVersionRow[];
}

type ListedServerRow = Omit<ListedServer, 'tools'>;
type ListedToolRow = ToolVersionRow & { mcp_server_id: string };

/** The user's own servers whose status is not 'revoked', oldest first; owner scoping is in the SQL. */
export async function listServers(c: pg.PoolClient, userId: string): Promise<ListedServer[]> {
  const servers = await c.query<ListedServerRow>(
    `SELECT id, name, url, prefix, credential_handle, schema_hash, listed_id FROM tools.mcp_server
     WHERE owner_id = $1 AND status IS DISTINCT FROM 'revoked' ORDER BY id`,
    [userId],
  );
  const tools = await c.query<ListedToolRow>(
    `SELECT DISTINCT ON (v.tool_id) t.mcp_server_id, ${TOOL_VERSION_COLUMNS} ${TOOL_VERSION_FROM}
     WHERE t.mcp_server_id = ANY($1) ORDER BY v.tool_id, v.version DESC`,
    [servers.rows.map((s) => s.id)],
  );
  return servers.rows.map((s) => ({
    ...s,
    tools: tools.rows.filter((t) => t.mcp_server_id === s.id),
  }));
}
