import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { withUserContext } from '@magnet/db';
import type { McpServerSchema, RegisterMcpServerRequest } from '@magnet/guard-proto';
import { requireCaller } from '@magnet/service-kit';
import type pg from 'pg';
import { newUlid, requireUserId } from './admin-common.js';
import { assertBindable, bindConnection } from './connections-admin.js';
import type { Req } from './admin-common.js';
import { formatFindings, lintDescription } from './lint.js';
import { mcpToolId, toolIdsOf, toolSlugs } from './mcp-introspector.js';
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
import { createApprove, createGetMcpServerChanges, createRefresh } from './mcp-refresh.js';
import { insertMcpVersion, insertServer, loadServer, serverView } from './mcp-store.js';
import type { ServerRow } from './mcp-store.js';
import type { ToolRiskLogger } from './tool-risk.js';
import { RISK_CLASS_NAMES, validateRiskClasses } from './tool-schema.js';

const DEFAULT_ACTION = 'call';
const PREFIX_RE = /^[a-z][a-z0-9_]{0,23}$/;
/** Model-facing tool names must match this. */
const MODEL_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

type ServerInit = MessageInitShape<typeof McpServerSchema>;
type Classes = Readonly<Record<string, string>>;
/** Server a tool version is pinned on: id, owner, tool name prefix and the toolSlugs of its tools. */
export type PinTarget = {
  id: string;
  userId: string;
  prefix: string;
  slugs?: ReadonlyMap<string, string>;
  /** Id of a tool by raw name (toolIdsOf); wins over `slugs` and is what stored versions are keyed on. */
  idOf?: (name: string) => string;
};

/** `<prefix>_<slug>`; InvalidArgument unless it is a valid model tool name. */
function modelToolName(prefix: string, name: string, slug: string): string {
  const full = `${prefix}_${slug}`;
  if (!MODEL_TOOL_NAME_RE.test(full)) throw invalid(`tool name out of range: ${name}`);
  return full;
}

/** @throws ConnectError InvalidArgument when a description fails lint or a tool name is empty or collides. */
export function assertTools(serverId: string, tools: readonly McpToolInfo[]): void {
  const ids = new Set<string>();
  const idOf = toolIdsOf(serverId, tools);
  for (const tool of tools) {
    const findings = lintDescription(tool.description);
    if (findings.length > 0) {
      throw invalid(
        `tool ${tool.name}: description failed lint: ${formatFindings(findings).join('; ')}`,
      );
    }
    const id = idOf(tool.name);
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

/** @throws ConnectError InvalidArgument unless `classes` is a valid class set for the tool. */
export function requiredClasses(tool: McpToolInfo, classes: Classes | undefined): Classes {
  const problems =
    classes === undefined
      ? ['missing risk class']
      : validateRiskClasses(schemaOf(tool, classes), classes);
  if (problems.length > 0 || classes === undefined) {
    throw invalid(`tool ${tool.name}: ${problems.join('; ')}`);
  }
  return classes;
}

/** Version insert parameters of `tool` on `server`. */
export function versionInput(
  server: PinTarget,
  tool: McpToolInfo,
  version: number,
  classes: Classes,
) {
  const toolId = server.idOf?.(tool.name) ?? mcpToolId(server.id, tool.name, server.slugs);
  return {
    serverId: server.id,
    userId: server.userId,
    toolId,
    // the model name ends in the same slug as the id, so the two never disagree
    name: modelToolName(server.prefix, tool.name, toolId.slice(`mcp_${server.id}_`.length)),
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
  const slugs = toolSlugs(tools.map((t) => t.name));
  const s = { id: newUlid(), userId: req.userId, prefix: req.prefix, slugs };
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

/**
 * Build the MCP half of the ToolAdmin service: PreviewMcpServer (introspect, lint, hash; no write),
 * RegisterMcpServer (re-introspect, require the reviewed schema_hash, pin),
 * RefreshMcpServer, ApproveMcpServerChange and GetMcpServerChanges (change review; mcp-refresh.ts).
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
    getMcpServerChanges: createGetMcpServerChanges(pool),
  };
}
