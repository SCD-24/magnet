import { createHash } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { withUserContext } from '@magnet/db';
import type {
  ApproveMcpServerChangeRequest,
  GetMcpServerChangesRequest,
  GetMcpServerChangesResponseSchema,
  McpServerSchema,
  McpToolChangeSchema,
  RefreshMcpServerRequest,
} from '@magnet/guard-proto';
import { requireCaller } from '@magnet/service-kit';
import type pg from 'pg';
import { z } from 'zod';
import { ULID_RE, requireUserId } from './admin-common.js';
import type { Req, ToolVersionRow } from './admin-common.js';
import {
  assertTools,
  collapseClasses,
  groupRiskClasses,
  requiredClasses,
  versionInput,
} from './mcp-admin.js';
import type { PinTarget } from './mcp-admin.js';
import { canonicalJson, schemaHash, toolIdsOf } from './mcp-introspector.js';
import type { McpIntrospector, McpToolInfo } from './mcp-introspector.js';
import { CALLERS, STRICTEST_CLASS, fetchTools, invalid, review } from './mcp-preview.js';
import {
  insertMcpVersion,
  latestVersions,
  liveVersions,
  mcpToolOf,
  ownersOf,
  revokeByName,
  revokedIds,
  loadOwnServer,
  parsePinned,
  revokeTools,
  saveApproved,
  saveRefreshed,
  serverOfConnection,
  serverView,
  setVersionStatus,
} from './mcp-store.js';
import type { LiveVersionRow, ServerRow } from './mcp-store.js';
import type { ToolRiskLogger } from './tool-risk.js';

const APPROVED = 'approved';
const PAUSED = 'paused';
const REVOKED = 'revoked';
const PENDING_REAPPROVAL = 'pending_reapproval';

type ServerInit = MessageInitShape<typeof McpServerSchema>;
type ChangesInit = MessageInitShape<typeof GetMcpServerChangesResponseSchema>;
type ChangeInit = MessageInitShape<typeof McpToolChangeSchema>;
type Classes = Readonly<Record<string, string>>;

/** How one tool of a pending change differs from the approved pin. */
export type ChangeKind = 'schema_changed' | 'description_changed' | 'new' | 'removed';

/** One tool of a pending change: the approved tool (`old`) and the server's current one (`fresh`). */
export interface ToolChange {
  name: string;
  kind: ChangeKind;
  old?: McpToolInfo;
  fresh?: McpToolInfo;
}

function sameSchema(a: unknown, b: unknown): boolean {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}

function kindOf(
  old: McpToolInfo | undefined,
  fresh: McpToolInfo,
  gone: boolean,
): ChangeKind | undefined {
  if (old === undefined || gone) return 'new';
  if (!sameSchema(old.inputSchema, fresh.inputSchema)) return 'schema_changed';
  return old.description === fresh.description ? undefined : 'description_changed';
}

/**
 * Compare the server's current tools with the approved pin. A tool whose versions are all revoked
 * (`isGone`) counts as new; an approved tool the server no longer lists is removed.
 */
export function diffTools(
  approved: readonly McpToolInfo[],
  fresh: readonly McpToolInfo[],
  isGone: (name: string) => boolean,
): ToolChange[] {
  const byName = new Map(approved.map((t) => [t.name, t]));
  const freshNames = new Set(fresh.map((t) => t.name));
  const changes: ToolChange[] = [];
  for (const tool of fresh) {
    const old = byName.get(tool.name);
    const kind = kindOf(old, tool, isGone(tool.name));
    if (kind !== undefined) changes.push({ name: tool.name, kind, old, fresh: tool });
  }
  for (const old of approved) {
    if (!freshNames.has(old.name)) changes.push({ name: old.name, kind: 'removed', old });
  }
  return changes.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function pinnedInputSchema(schema: unknown): unknown {
  const parsed = z.object({ input_schema: z.unknown().optional() }).safeParse(schema);
  return parsed.success ? parsed.data.input_schema : undefined;
}

/**
 * A version runs only while its pinned input schema is the server's current one: other approved
 * versions of a tool the server still lists are paused; paused ones whose schema is current again resume.
 * Rows are matched to the server's tools by the raw name they were pinned for, not by id: a refresh
 * can change a tool's id (see toolSlugs), and the old id's row must still follow the schema.
 */
async function reconcilePauses(
  c: pg.PoolClient,
  rows: readonly LiveVersionRow[],
  freshByName: ReadonlyMap<string, McpToolInfo>,
): Promise<void> {
  for (const row of rows) {
    const name = mcpToolOf(row.schema);
    const fresh = name === undefined ? undefined : freshByName.get(name);
    if (fresh === undefined) continue;
    const target = sameSchema(pinnedInputSchema(row.schema), fresh.inputSchema) ? APPROVED : PAUSED;
    if (row.status !== target) await setVersionStatus(c, row, target);
  }
}

async function requireServer(
  c: pg.PoolClient,
  userId: string,
  id: string,
  lock: boolean,
): Promise<ServerRow> {
  const row = await loadOwnServer(c, userId, id, lock);
  if (row === undefined) throw new ConnectError('unknown mcp server', Code.NotFound);
  return row;
}

/** Listed servers are re-pinned from the catalogue data, never reviewed against the live server. */
function assertCustom(row: ServerRow): void {
  if (row.listed_id !== null) {
    throw new ConnectError('listed_server_not_reviewable', Code.FailedPrecondition);
  }
}

/**
 * Apply a refresh: tools removed from the server are revoked, versions whose schema is no longer
 * the server's are paused (others stay live), and any difference from the approved pin (new tools,
 * changed descriptions or schemas, removals) is saved as the pending change; none clears it.
 */
async function applyRefresh(
  c: pg.PoolClient,
  userId: string,
  id: string,
  fresh: McpToolInfo[],
): Promise<ServerInit> {
  const row = await requireServer(c, userId, id, true);
  assertCustom(row);
  const pinned = parsePinned(row.pinned_tools);
  const latest = await latestVersions(c, id);
  const [gone, freshIdOf] = [revokedIds(latest), toolIdsOf(id, fresh, ownersOf(latest))];
  const changes = diffTools(pinned.tools, fresh, (name) => gone.has(freshIdOf(name)));
  const removed = changes.filter((ch) => ch.kind === 'removed').map((ch) => ch.name);
  await revokeByName(c, id, removed);
  await reconcilePauses(c, await liveVersions(c, id), new Map(fresh.map((t) => [t.name, t])));
  const { credentialHandle, tools } = pinned;
  const pending =
    changes.length === 0 ? {} : { pending: { schemaHash: schemaHash(fresh), tools: fresh } };
  await saveRefreshed(c, id, { credentialHandle, tools, ...pending });
  return serverView(c, await requireServer(c, userId, id, false));
}

/** Descriptions cut as a register cuts them; annotations dropped. */
function asPinned(tools: readonly McpToolInfo[]): McpToolInfo[] {
  return review(tools).reviewed.map(({ tool: { name, description, inputSchema } }) => ({
    name,
    description,
    inputSchema,
  }));
}

/**
 * Re-introspect one of the user's custom servers and apply the result (see applyRefresh).
 * @throws ConnectError NotFound for a server the user does not own; FailedPrecondition
 * 'listed_server_not_reviewable' for a listed one; InvalidArgument when a description fails lint
 * (nothing is written).
 */
export async function refreshServer(
  pool: pg.Pool,
  introspect: McpIntrospector,
  userId: string,
  serverId: string,
): Promise<ServerInit> {
  const server = await withUserContext(pool, userId, (c) =>
    requireServer(c, userId, serverId, false),
  );
  assertCustom(server);
  const { credentialHandle } = parsePinned(server.pinned_tools);
  const authMethod = server.auth_method ?? '';
  const fresh = asPinned(
    await fetchTools(introspect, { userId, url: server.url, authMethod, credentialHandle }),
  );
  assertTools(server.id, fresh);
  return withUserContext(pool, userId, (c) => applyRefresh(c, userId, server.id, fresh));
}

/** RefreshMcpServer handler. */
export function createRefresh(pool: pg.Pool, introspect: McpIntrospector, logger: ToolRiskLogger) {
  return async (req: Req<RefreshMcpServerRequest>, ctx: HandlerContext): Promise<ServerInit> => {
    requireCaller(ctx, CALLERS);
    requireUserId(req.userId);
    const view = await refreshServer(pool, introspect, req.userId, req.serverId);
    logger.info({ serverId: req.serverId }, 'mcp server refreshed');
    return view;
  };
}

function stringRecord(value: unknown): Classes | undefined {
  const parsed = z.record(z.string(), z.string()).safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function isUnchanged(prev: ToolVersionRow | undefined, tool: McpToolInfo): prev is ToolVersionRow {
  return (
    prev !== undefined &&
    prev.status === APPROVED &&
    prev.description === tool.description &&
    sameSchema(pinnedInputSchema(prev.schema), tool.inputSchema)
  );
}

/**
 * Unchanged tools with unchanged classes keep their version; anything else gets version+1 with the
 * given classes, else the unchanged tool's classes, else the strictest class.
 */
export async function applyTool(
  c: pg.PoolClient,
  server: PinTarget,
  tool: McpToolInfo,
  found: ToolVersionRow | undefined,
  given: Classes | undefined,
): Promise<void> {
  // an id is only ever reused for the raw name it was minted for: grants and policies key on it
  const prev = found !== undefined && mcpToolOf(found.schema) === tool.name ? found : undefined;
  const unchanged = isUnchanged(prev, tool);
  const prevClasses = unchanged ? stringRecord(prev.risk_classes) : undefined;
  const fallback = prevClasses ?? { call: STRICTEST_CLASS };
  const classes = requiredClasses(tool, given ?? fallback);
  if (unchanged && canonicalJson(classes) === canonicalJson(prevClasses)) return;
  await insertMcpVersion(c, versionInput(server, tool, (prev?.version ?? 0) + 1, classes));
}

/** Lock the server row and return its pending change, or FailedPrecondition 'no_pending_change'. */
export async function lockPending(c: pg.PoolClient, userId: string, serverId: string) {
  const row = await requireServer(c, userId, serverId, true);
  assertCustom(row);
  const pinned = parsePinned(row.pinned_tools);
  if (row.approval_status !== PENDING_REAPPROVAL || pinned.pending === undefined) {
    throw new ConnectError('no_pending_change', Code.FailedPrecondition);
  }
  return { row, pinned, pending: pinned.pending };
}

/** Version every pending tool (see applyTool) and revoke the server's tools it no longer lists. */
export async function applyTools(
  c: pg.PoolClient,
  target: PinTarget,
  tools: readonly McpToolInfo[],
  riskClasses: Classes,
): Promise<void> {
  const rows = await latestVersions(c, target.id);
  const latest = new Map(rows.map((r) => [r.tool_id, r]));
  const grouped = groupRiskClasses(tools, riskClasses);
  const idOf = toolIdsOf(target.id, tools, ownersOf(rows));
  for (const tool of tools) {
    const prev = latest.get(idOf(tool.name));
    const given = collapseClasses(grouped.get(tool.name));
    await applyTool(c, { ...target, idOf }, tool, prev, given);
  }
  const keep = new Set(tools.map((t) => idOf(t.name)));
  await revokeTools(
    c,
    [...latest.keys()].filter((id) => !keep.has(id)),
  );
}

async function applyApproval(
  c: pg.PoolClient,
  req: Req<ApproveMcpServerChangeRequest>,
): Promise<ServerInit> {
  const { row, pinned, pending } = await lockPending(c, req.userId, req.serverId);
  if (pending.schemaHash !== req.expectedSchemaHash) {
    throw new ConnectError('schema_changed_since_review', Code.FailedPrecondition);
  }
  const { tools } = pending;
  assertTools(row.id, tools);
  const target = { id: row.id, userId: req.userId, prefix: row.prefix ?? '' };
  await applyTools(c, target, tools, req.riskClasses);
  await saveApproved(
    c,
    row.id,
    { credentialHandle: pinned.credentialHandle, tools },
    pending.schemaHash,
  );
  return serverView(c, await requireServer(c, req.userId, row.id, false));
}

/** ApproveMcpServerChange handler. */
export function createApprove(pool: pg.Pool, logger: ToolRiskLogger) {
  return async (
    req: Req<ApproveMcpServerChangeRequest>,
    ctx: HandlerContext,
  ): Promise<ServerInit> => {
    requireCaller(ctx, CALLERS);
    requireUserId(req.userId);
    const view = await withUserContext(pool, req.userId, (c) => applyApproval(c, req));
    logger.info({ serverId: req.serverId }, 'mcp server change approved');
    return view;
  };
}

function inputSchemaHash(tool: McpToolInfo | undefined): string {
  if (tool === undefined) return '';
  return createHash('sha256')
    .update(canonicalJson(tool.inputSchema ?? null))
    .digest('hex');
}

function toChange(change: ToolChange, paused: boolean): ChangeInit {
  return {
    name: change.name,
    kind: change.kind,
    oldDescription: change.kind === 'new' ? '' : (change.old?.description ?? ''),
    newDescription: change.fresh?.description ?? '',
    oldSchemaHash: change.kind === 'new' ? '' : inputSchemaHash(change.old),
    newSchemaHash: inputSchemaHash(change.fresh),
    proposedClass: STRICTEST_CLASS,
    paused,
  };
}

async function resolveServerId(
  c: pg.PoolClient,
  req: Req<GetMcpServerChangesRequest>,
): Promise<string> {
  if (req.serverId !== '') return req.serverId;
  if (!ULID_RE.test(req.connectionId)) throw invalid('server_id or connection_id required');
  const serverId = await serverOfConnection(c, req.userId, req.connectionId);
  if (serverId === undefined) throw new ConnectError('unknown connection', Code.NotFound);
  if (serverId === null) throw new ConnectError('unknown mcp server', Code.NotFound);
  return serverId;
}

async function pendingChanges(
  c: pg.PoolClient,
  req: Req<GetMcpServerChangesRequest>,
): Promise<ChangesInit> {
  const row = await requireServer(c, req.userId, await resolveServerId(c, req), false);
  const { tools, pending } = parsePinned(row.pinned_tools);
  if (row.approval_status !== PENDING_REAPPROVAL || pending === undefined) {
    return { serverId: row.id, schemaHash: '', changes: [] };
  }
  const rows = await latestVersions(c, row.id);
  const status = new Map(rows.map((r) => [r.tool_id, r.status]));
  const pendingIdOf = toolIdsOf(row.id, pending.tools, ownersOf(rows));
  const isGone = (name: string) => status.get(pendingIdOf(name)) === REVOKED;
  // paused is read by raw name: the paused row can carry the id from before a refresh changed it
  const paused = rows.filter((r) => r.status === PAUSED).map((r) => mcpToolOf(r.schema));
  const pausedNames = new Set(paused);
  const changes = diffTools(tools, pending.tools, isGone);
  return {
    serverId: row.id,
    schemaHash: pending.schemaHash,
    changes: changes.map((ch) => toChange(ch, pausedNames.has(ch.name))),
  };
}

/**
 * GetMcpServerChanges handler: the pending change of one of the caller's own servers (by
 * server_id, else by connection_id), tool by tool against the approved pin.
 * @param pool - pg pool; queries run under RLS with owner scoping in the SQL.
 */
export function createGetMcpServerChanges(pool: pg.Pool) {
  return async (
    req: Req<GetMcpServerChangesRequest>,
    ctx: HandlerContext,
  ): Promise<ChangesInit> => {
    requireCaller(ctx, CALLERS);
    requireUserId(req.userId);
    return withUserContext(pool, req.userId, (c) => pendingChanges(c, req));
  };
}
