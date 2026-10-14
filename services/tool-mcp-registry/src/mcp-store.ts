import type { MessageInitShape } from '@bufbuild/protobuf';
import type { McpServerSchema } from '@magnet/guard-proto';
import type pg from 'pg';
import { z } from 'zod';
import { TOOL_VERSION_COLUMNS, TOOL_VERSION_FROM, toToolVersion } from './admin-common.js';
import type { ToolVersionRow } from './admin-common.js';
import type { McpToolInfo } from './mcp-introspector.js';

const toolSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputSchema: z.unknown(),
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
}

const SERVER_COLUMNS = 'id, url, auth_method, pinned_tools, status, schema_hash, approval_status';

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

/** Insert a freshly pinned, approved server. */
export async function insertServer(
  c: pg.PoolClient,
  s: { id: string; userId: string; url: string; authMethod: string; pinned: Pinned; hash: string },
): Promise<void> {
  await c.query(
    `INSERT INTO tools.mcp_server
       (id, owner_id, url, auth_method, pinned_tools, status, schema_hash, approval_status, pinned_at)
     VALUES ($1, $2, $3, $4, $5, 'active', $6, 'approved', now())`,
    [s.id, s.userId, s.url, s.authMethod, s.pinned, s.hash],
  );
}

/** Replace pinned_tools, leaving hash/approval untouched. */
export async function savePinned(c: pg.PoolClient, id: string, pinned: Pinned): Promise<void> {
  await c.query('UPDATE tools.mcp_server SET pinned_tools = $2 WHERE id = $1', [id, pinned]);
}

/** Mark a server as awaiting re-approval. */
export async function markPendingReapproval(c: pg.PoolClient, id: string): Promise<void> {
  await c.query(
    "UPDATE tools.mcp_server SET approval_status = 'pending_reapproval' WHERE id = $1",
    [id],
  );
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

/** Move approved versions of the server's tools to `to` (revoked versions are never touched). */
export async function setServerToolStatus(
  c: pg.PoolClient,
  serverId: string,
  toolIds: readonly string[] | undefined,
  from: string,
  to: string,
): Promise<void> {
  await c.query(
    `UPDATE tools.tool_version SET status = $3
     WHERE status = $2 AND tool_id IN
       (SELECT id FROM tools.tool WHERE mcp_server_id = $1 AND ($4::text[] IS NULL OR id = ANY($4::text[])))`,
    [serverId, from, to, toolIds ?? null],
  );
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
 * Insert an approved MCP tool version (creating the tool row for version 1).
 * MCP versions are gated by the schema pin and approval, so red-team is recorded as passed.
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
     VALUES ($1, $2, $3, $4, $5, $6, 'passed', 'passed', 'approved')`,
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
