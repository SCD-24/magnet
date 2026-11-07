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
import { requireCaller, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { z } from 'zod';
import { newUlid, requireUserId } from './admin-common.js';
import type { Req, ToolVersionRow } from './admin-common.js';
import { formatFindings, lintDescription } from './lint.js';
import { canonicalJson, mcpToolId, schemaHash } from './mcp-introspector.js';
import type { McpIntrospector, McpToolInfo } from './mcp-introspector.js';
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
import { validateRiskClasses } from './tool-schema.js';

const CALLERS = [spiffeId('platform-api')];
const DEFAULT_ACTION = 'call';

type ServerInit = MessageInitShape<typeof McpServerSchema>;
type Classes = Readonly<Record<string, string>>;

function invalid(message: string): ConnectError {
  return new ConnectError(message, Code.InvalidArgument);
}

/** No executor exists for MCP servers yet; every MCP RPC is rejected before any read or write. */
function assertSupported(): void {
  throw new ConnectError('tool_kind_unsupported', Code.FailedPrecondition);
}

function assertUrl(url: string): void {
  let protocol = '';
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw invalid('invalid url');
  }
  if (protocol !== 'https:' && protocol !== 'http:') throw invalid('url must be http(s)');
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

function versionInput(
  server: { id: string; userId: string },
  tool: McpToolInfo,
  version: number,
  classes: Classes,
) {
  return {
    serverId: server.id,
    userId: server.userId,
    toolId: mcpToolId(server.id, tool.name),
    name: tool.name,
    description: tool.description,
    version,
    schema: schemaOf(tool, classes),
    classes,
  };
}

async function pinServer(
  pool: pg.Pool,
  req: Req<RegisterMcpServerRequest>,
  tools: McpToolInfo[],
): Promise<ServerInit> {
  const id = newUlid();
  assertTools(id, tools);
  const grouped = groupRiskClasses(tools, req.riskClasses);
  const plans = tools.map((t) => ({ tool: t, classes: requiredClasses(t, grouped.get(t.name)) }));
  const pinned = { credentialHandle: req.credentialHandle, tools };
  return withUserContext(pool, req.userId, async (c) => {
    const s = { id, userId: req.userId, url: req.url, authMethod: req.authMethod };
    await insertServer(c, { ...s, pinned, hash: schemaHash(tools) });
    for (const p of plans) await insertMcpVersion(c, versionInput(s, p.tool, 1, p.classes));
    return serverView(c, (await loadServer(c, id)) as ServerRow);
  });
}

function createRegister(pool: pg.Pool, introspect: McpIntrospector, logger: ToolRiskLogger) {
  return async (req: Req<RegisterMcpServerRequest>, ctx: HandlerContext): Promise<ServerInit> => {
    requireCaller(ctx, CALLERS);
    assertSupported();
    requireUserId(req.userId);
    assertUrl(req.url);
    const { userId, url, authMethod, credentialHandle } = req;
    const tools = await introspect({ userId, url, authMethod, credentialHandle });
    const server = await pinServer(pool, req, tools);
    logger.info({ serverId: server.id, tools: tools.length }, 'mcp server pinned');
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
    assertSupported();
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
  server: { id: string; userId: string },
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
      { id: row.id, userId },
      tool,
      existing.get(tool.name),
      grouped.get(tool.name),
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
    assertSupported();
    requireUserId(req.userId);
    const view = await withUserContext(pool, req.userId, (c) => applyApproval(c, req.userId, req));
    logger.info({ serverId: req.serverId }, 'mcp server change approved');
    return view;
  };
}

/**
 * Build the MCP half of the ToolAdmin service: RegisterMcpServer (introspect + pin),
 * RefreshMcpServer (re-introspect; a changed schema_hash needs re-approval) and
 * ApproveMcpServerChange (apply the pending schema, version changed tools, revoke removed ones).
 * @param pool - pg pool; every query runs under RLS for the acting user.
 * @param logger - structured logger.
 * @param introspect - lists a server's tools (connector-runner McpIntrospection client).
 */
export function createMcpAdmin(pool: pg.Pool, logger: ToolRiskLogger, introspect: McpIntrospector) {
  return {
    registerMcpServer: createRegister(pool, introspect, logger),
    refreshMcpServer: createRefresh(pool, introspect, logger),
    approveMcpServerChange: createApprove(pool, logger),
  };
}
