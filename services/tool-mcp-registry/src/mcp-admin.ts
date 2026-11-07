import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { withUserContext } from '@magnet/db';
import type {
  ApproveMcpServerChangeRequest,
  McpServerSchema,
  RefreshMcpServerRequest,
  RegisterMcpServerRequest,
} from '@magnet/guard-proto';
import { requireCaller } from '@magnet/service-kit';
import type pg from 'pg';
import { z } from 'zod';
import { newUlid, requireUserId } from './admin-common.js';
import { assertBindable, bindConnection } from './connections-admin.js';
import type { Req, ToolVersionRow } from './admin-common.js';
import { formatFindings, lintDescription } from './lint.js';
import { canonicalJson, mcpToolId, sanitizeToolName, schemaHash } from './mcp-introspector.js';
import type { McpIntrospector, McpToolInfo } from './mcp-introspector.js';
import {
  CALLERS,
  STRICTEST_CLASS,
  assertUrl,
  createPreview,
  fetchTools,
  invalid,
  review,
} from './mcp-preview.js';
import {
  insertMcpVersion,
  insertServer,
  latestVersions,
  loadServer,
  markPendingReapproval,
  parsePinned,
  saveApproved,
  savePinned,
  serverView,
} from './mcp-store.js';
import type { ServerRow } from './mcp-store.js';
import type { ToolRiskLogger } from './tool-risk.js';
import { RISK_CLASS_NAMES, validateRiskClasses } from './tool-schema.js';

const DEFAULT_ACTION = 'call';
const PREFIX_RE = /^[a-z][a-z0-9_]{0,23}$/;
/** Model-facing tool names must match this. */
const MODEL_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

type ServerInit = MessageInitShape<typeof McpServerSchema>;
type Classes = Readonly<Record<string, string>>;
type PinTarget = { id: string; userId: string; prefix: string };

/** Refresh and approve stay disabled until change review exists for MCP servers; rejected before any read or write. */
function assertRefreshSupported(): void {
  throw new ConnectError('mcp_refresh_unsupported', Code.FailedPrecondition);
}

/** `<prefix>_<sanitized name>`; InvalidArgument unless it is a valid model tool name. */
function modelToolName(prefix: string, name: string): string {
  const full = `${prefix}_${sanitizeToolName(name)}`;
  if (!MODEL_TOOL_NAME_RE.test(full)) throw invalid(`tool name out of range: ${name}`);
  return full;
}

function assertTools(serverId: string, tools: readonly McpToolInfo[]): void {
  const ids = new Set<string>();
  for (const tool of tools) {
    const findings = lintDescription(tool.description);
    if (findings.length > 0) {
      throw invalid(
        `tool ${tool.name}: description failed lint: ${formatFindings(findings).join('; ')}`,
      );
    }
    const id = mcpToolId(serverId, tool.name);
    if (tool.name === '' || ids.has(id))
      throw invalid(`duplicate or empty tool name: ${tool.name}`);
    ids.add(id);
  }
}

function ownerOf(names: readonly string[], key: string): string | undefined {
  const owners = names.filter((n) => key === n || key.startsWith(`${n}:`));
  return owners.sort((a, b) => b.length - a.length)[0];
}

/**
 * Group '<tool>:<action>' / '<tool>' keyed risk classes by MCP tool (a bare tool key means action 'call').
 * @throws ConnectError InvalidArgument when a key names no tool.
 */
export function groupRiskClasses(
  tools: readonly McpToolInfo[],
  classes: Classes,
): Map<string, Record<string, string>> {
  const names = tools.map((t) => t.name);
  const grouped = new Map<string, Map<string, string>>();
  for (const [key, cls] of Object.entries(classes)) {
    const owner = ownerOf(names, key);
    if (owner === undefined) throw invalid(`risk_classes key matches no tool: ${key}`);
    const action = key === owner ? DEFAULT_ACTION : key.slice(owner.length + 1);
    grouped.set(owner, (grouped.get(owner) ?? new Map<string, string>()).set(action, cls));
  }
  return new Map([...grouped].map(([name, actions]) => [name, Object.fromEntries(actions)]));
}

/** Rank in RISK_CLASS_NAMES (least to most strict); an unknown name ranks highest so validation still rejects it. */
function strictness(cls: string): number {
  const i = RISK_CLASS_NAMES.indexOf(cls);
  return i === -1 ? RISK_CLASS_NAMES.length : i;
}

/**
 * Every action of an MCP tool sends the same upstream tools/call, so a tool is exposed as one
 * action carrying the strictest of its supplied classes.
 */
export function collapseClasses(classes: Classes | undefined): Classes | undefined {
  const supplied = Object.values(classes ?? {});
  if (supplied.length === 0) return undefined;
  const strictest = supplied.reduce((a, b) => (strictness(b) > strictness(a) ? b : a));
  return { [DEFAULT_ACTION]: strictest };
}

function schemaOf(tool: McpToolInfo, classes: Classes): Record<string, unknown> {
  return { actions: Object.keys(classes), input_schema: tool.inputSchema, mcp_tool: tool.name };
}

function requiredClasses(tool: McpToolInfo, classes: Classes | undefined): Classes {
  const problems =
    classes === undefined
      ? ['missing risk class']
      : validateRiskClasses(schemaOf(tool, classes), classes);
  if (problems.length > 0 || classes === undefined) {
    throw invalid(`tool ${tool.name}: ${problems.join('; ')}`);
  }
  return classes;
}

function versionInput(server: PinTarget, tool: McpToolInfo, version: number, classes: Classes) {
  return {
    serverId: server.id,
    userId: server.userId,
    toolId: mcpToolId(server.id, tool.name),
    name: modelToolName(server.prefix, tool.name),
    description: tool.description,
    version,
    schema: schemaOf(tool, classes),
    classes,
  };
}

/** Listing a server was pinned from: the listed connector id and the revision of its tools. */
export interface ListedPin {
  id: string;
  revision: string;
}

async function markListed(c: pg.PoolClient, serverId: string, listed?: ListedPin): Promise<void> {
  if (listed === undefined) return;
  await c.query('UPDATE tools.mcp_server SET listed_id = $2, listed_revision = $3 WHERE id = $1', [
    serverId,
    listed.id,
    listed.revision,
  ]);
}

/**
 * Pin `tools` (already reviewed and hashed); every write happens after all validation.
 * @param listed - set when the tools come from a listed connector; recorded on the server row.
 */
export async function pinServer(
  pool: pg.Pool,
  req: Req<RegisterMcpServerRequest>,
  tools: McpToolInfo[],
  hash: string,
  listed?: ListedPin,
): Promise<ServerInit> {
  const s = { id: newUlid(), userId: req.userId, prefix: req.prefix };
  assertTools(s.id, tools);
  const grouped = groupRiskClasses(tools, req.riskClasses);
  const strictest = { [DEFAULT_ACTION]: STRICTEST_CLASS };
  const inputs = tools.map((t) =>
    versionInput(s, t, 1, requiredClasses(t, collapseClasses(grouped.get(t.name)) ?? strictest)),
  );
  const { url, authMethod, credentialHandle } = req;
  return withUserContext(pool, req.userId, async (c) => {
    const pinned = { credentialHandle, tools };
    await insertServer(c, { ...s, url, authMethod, credentialHandle, pinned, hash });
    await markListed(c, s.id, listed);
    await bindConnection(c, req, s.id);
    for (const input of inputs) await insertMcpVersion(c, input);
    return serverView(c, (await loadServer(c, s.id)) as ServerRow);
  });
}

function createRegister(pool: pg.Pool, introspect: McpIntrospector, logger: ToolRiskLogger) {
  return async (req: Req<RegisterMcpServerRequest>, ctx: HandlerContext): Promise<ServerInit> => {
    requireCaller(ctx, CALLERS);
    requireUserId(req.userId);
    assertUrl(req.url);
    if (!PREFIX_RE.test(req.prefix)) throw invalid('invalid prefix');
    const { userId, url, authMethod, credentialHandle } = req;
    await assertBindable(pool, req);
    const { pinnable, hash } = review(
      await fetchTools(introspect, { userId, url, authMethod, credentialHandle }),
    );
    if (hash !== req.expectedSchemaHash) {
      throw new ConnectError('schema_changed_since_review', Code.FailedPrecondition);
    }
    const server = await pinServer(pool, req, pinnable, hash);
    logger.info({ serverId: server.id, tools: pinnable.length }, 'mcp server pinned');
    return server;
  };
}

async function requireServer(c: pg.PoolClient, id: string, lock: boolean): Promise<ServerRow> {
  const row = await loadServer(c, id, lock);
  if (row === undefined) throw new ConnectError('unknown mcp server', Code.NotFound);
  return row;
}

async function revokeRemoved(
  c: pg.PoolClient,
  existing: Map<string, ToolVersionRow>,
  tools: readonly McpToolInfo[],
): Promise<void> {
  const keep = new Set(tools.map((t) => t.name));
  for (const [name, row] of existing) {
    if (keep.has(name)) continue;
    await c.query(
      "UPDATE tools.tool_version SET status = 'revoked' WHERE tool_id = $1 AND status <> 'revoked'",
      [row.tool_id],
    );
  }
}

/**
 * A changed schema is saved as the pending pin and the server awaits re-approval; tools gone from
 * the server are revoked now. Existing approved versions stay usable, and new versions only
 * appear at approval. A differing change while one is pending is rejected; an identical one is a no-op.
 */
async function applyRefresh(
  c: pg.PoolClient,
  id: string,
  fresh: McpToolInfo[],
  hash: string,
): Promise<ServerInit> {
  const row = await requireServer(c, id, true);
  const pinned = parsePinned(row.pinned_tools);
  const waiting = row.approval_status === 'pending_reapproval' ? pinned.pending : undefined;
  if (waiting !== undefined && waiting.schemaHash !== hash) {
    throw new ConnectError('reapproval_pending', Code.FailedPrecondition);
  }
  if (waiting === undefined && row.schema_hash !== hash) {
    await savePinned(c, id, { ...pinned, pending: { schemaHash: hash, tools: fresh } });
    await markPendingReapproval(c, id);
    const existing = new Map((await latestVersions(c, id)).map((r) => [r.name ?? '', r]));
    await revokeRemoved(c, existing, fresh);
  }
  return serverView(c, await requireServer(c, id, false));
}

function createRefresh(pool: pg.Pool, introspect: McpIntrospector, logger: ToolRiskLogger) {
  return async (req: Req<RefreshMcpServerRequest>, ctx: HandlerContext): Promise<ServerInit> => {
    requireCaller(ctx, CALLERS);
    assertRefreshSupported();
    const { userId } = req;
    requireUserId(userId);
    const server = await withUserContext(pool, userId, (c) =>
      requireServer(c, req.serverId, false),
    );
    const credentialHandle = parsePinned(server.pinned_tools).credentialHandle;
    const fresh = await introspect({
      userId,
      url: server.url,
      authMethod: server.auth_method ?? '',
      credentialHandle,
    });
    assertTools(server.id, fresh);
    const hash = schemaHash(fresh);
    const view = await withUserContext(pool, userId, (c) =>
      applyRefresh(c, server.id, fresh, hash),
    );
    logger.info({ serverId: server.id }, 'mcp server refreshed');
    return view;
  };
}

function stringRecord(value: unknown): Classes | undefined {
  const parsed = z.record(z.string()).safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function pinnedInputSchema(schema: unknown): unknown {
  const parsed = z.object({ input_schema: z.unknown() }).safeParse(schema);
  return parsed.success ? parsed.data.input_schema : undefined;
}

function isUnchanged(prev: ToolVersionRow | undefined, tool: McpToolInfo): prev is ToolVersionRow {
  return (
    prev !== undefined &&
    prev.status !== 'revoked' &&
    prev.description === tool.description &&
    canonicalJson(pinnedInputSchema(prev.schema)) === canonicalJson(tool.inputSchema)
  );
}

/** Unchanged tools with unchanged classes keep their version; anything else gets a new version. */
async function applyTool(
  c: pg.PoolClient,
  server: PinTarget,
  tool: McpToolInfo,
  prev: ToolVersionRow | undefined,
  given: Classes | undefined,
): Promise<void> {
  const unchanged = isUnchanged(prev, tool);
  const prevClasses = unchanged ? stringRecord(prev.risk_classes) : undefined;
  const classes = requiredClasses(tool, given ?? prevClasses);
  if (unchanged && canonicalJson(classes) === canonicalJson(prevClasses)) {
    return;
  }
  const input = versionInput(server, tool, (prev?.version ?? 0) + 1, classes);
  await insertMcpVersion(c, { ...input, toolId: prev?.tool_id ?? input.toolId });
}

/** Lock the server row and return its pending change, or FailedPrecondition 'no_pending_change'. */
async function lockPending(c: pg.PoolClient, serverId: string) {
  const row = await requireServer(c, serverId, true);
  const pinned = parsePinned(row.pinned_tools);
  if (row.approval_status !== 'pending_reapproval' || pinned.pending === undefined) {
    throw new ConnectError('no_pending_change', Code.FailedPrecondition);
  }
  return { row, pinned, pending: pinned.pending };
}

async function applyApproval(
  c: pg.PoolClient,
  userId: string,
  req: Req<ApproveMcpServerChangeRequest>,
): Promise<ServerInit> {
  const { row, pinned, pending } = await lockPending(c, req.serverId);
  const { tools, schemaHash: hash } = pending;
  assertTools(row.id, tools);
  const existing = new Map((await latestVersions(c, row.id)).map((r) => [r.name ?? '', r]));
  const grouped = groupRiskClasses(tools, req.riskClasses);
  for (const tool of tools) {
    await applyTool(
      c,
      { id: row.id, userId, prefix: row.prefix ?? '' },
      tool,
      existing.get(tool.name),
      collapseClasses(grouped.get(tool.name)),
    );
  }
  await revokeRemoved(c, existing, tools);
  await saveApproved(c, row.id, { credentialHandle: pinned.credentialHandle, tools }, hash);
  return serverView(c, await requireServer(c, row.id, false));
}

function createApprove(pool: pg.Pool, logger: ToolRiskLogger) {
  return async (
    req: Req<ApproveMcpServerChangeRequest>,
    ctx: HandlerContext,
  ): Promise<ServerInit> => {
    requireCaller(ctx, CALLERS);
    assertRefreshSupported();
    requireUserId(req.userId);
    const view = await withUserContext(pool, req.userId, (c) => applyApproval(c, req.userId, req));
    logger.info({ serverId: req.serverId }, 'mcp server change approved');
    return view;
  };
}

/**
 * Build the MCP half of the ToolAdmin service: PreviewMcpServer (introspect, lint, hash; no write),
 * RegisterMcpServer (re-introspect, require the reviewed schema_hash, pin),
 * RefreshMcpServer (re-introspect; a changed schema_hash needs re-approval) and
 * ApproveMcpServerChange (apply the pending schema, version changed tools, revoke removed ones).
 * Refresh and approve currently answer FailedPrecondition 'mcp_refresh_unsupported'.
 * @param pool - pg pool; every query runs under RLS for the acting user.
 * @param logger - structured logger.
 * @param introspect - lists a server's tools (Policy Guard IntrospectMcpServer client).
 */
export function createMcpAdmin(pool: pg.Pool, logger: ToolRiskLogger, introspect: McpIntrospector) {
  return {
    previewMcpServer: createPreview(introspect, logger),
    registerMcpServer: createRegister(pool, introspect, logger),
    refreshMcpServer: createRefresh(pool, introspect, logger),
    approveMcpServerChange: createApprove(pool, logger),
  };
}
