import { createHash } from 'node:crypto';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { PolicyGuard } from '@magnet/guard-proto';

/** A tool as exposed by a remote MCP server. */
export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: unknown;
  /** UNTRUSTED hint from the server; not validated, excluded from schemaHash. */
  annotations?: unknown;
}

/** Arguments to list a server's tools. credentialHandle is opaque, never a secret. */
export interface IntrospectRequest {
  userId: string;
  url: string;
  authMethod: string;
  credentialHandle: string;
}

/** Lists the tools of an MCP server. */
export type McpIntrospector = (req: IntrospectRequest) => Promise<McpToolInfo[]>;

/** mTLS material for the Policy Guard channel. */
export interface IntrospectorTls {
  cert: string | Buffer;
  key: string | Buffer;
  ca: string | Buffer;
}

/**
 * Canonical JSON: recursively sorted object keys, no whitespace.
 * @param value - JSON-compatible value.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * sha256 hex over the canonical JSON of [{name, description, input_schema}] sorted by name.
 * @param tools - the server's tools.
 */
export function schemaHash(tools: readonly McpToolInfo[]): string {
  const sorted = tools
    .map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema ?? null }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return createHash('sha256').update(canonicalJson(sorted)).digest('hex');
}

/** Replace every character outside [A-Za-z0-9_-] with '_'. */
export function sanitizeToolName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * Tool id for an MCP tool: `mcp_<server ULID>_<sanitized name>`; never contains '@', ':' or whitespace.
 * @param serverId - MCP server ULID.
 * @param name - raw MCP tool name.
 */
export function mcpToolId(serverId: string, name: string): string {
  return `mcp_${serverId}_${sanitizeToolName(name)}`;
}

/** Upper bound on pages per introspection; the Guard caps a chain at the same number. */
const MAX_PAGES = 10;

function invalid(): ConnectError {
  return new ConnectError('MCP server returned an invalid tool list', Code.FailedPrecondition);
}

/**
 * Parse one page's tools_json; annotations are kept unvalidated.
 * @param toolsJson - JSON array text from the Guard.
 */
export function parseTools(toolsJson: string): McpToolInfo[] {
  let raw: unknown;
  try {
    raw = JSON.parse(toolsJson);
  } catch {
    throw invalid();
  }
  if (!Array.isArray(raw)) throw invalid();
  return raw.map((t: unknown) => {
    const item = (t ?? {}) as {
      name?: unknown;
      description?: unknown;
      inputSchema?: unknown;
      annotations?: unknown;
    };
    if (typeof item.name !== 'string') throw invalid();
    return {
      name: item.name,
      description: typeof item.description === 'string' ? item.description : '',
      inputSchema: item.inputSchema ?? {},
      ...(item.annotations === undefined ? {} : { annotations: item.annotations }),
    };
  });
}

/**
 * Follow next_cursor until empty, merging pages in order; capped at MAX_PAGES.
 * @param client - Policy Guard client.
 * @param req - introspection arguments, forwarded on every page.
 */
export async function collectPages(
  client: Client<typeof PolicyGuard>,
  req: IntrospectRequest,
): Promise<McpToolInfo[]> {
  const tools: McpToolInfo[] = [];
  let cursor = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await client.introspectMcpServer({
      userId: req.userId,
      url: req.url,
      credentialHandle: req.credentialHandle,
      cursor,
    });
    tools.push(...parseTools(res.toolsJson));
    if (res.nextCursor === '') return tools;
    cursor = res.nextCursor;
  }
  throw new ConnectError('MCP server returned too many tool pages', Code.FailedPrecondition);
}

/**
 * Create an introspector backed by the Policy Guard's IntrospectMcpServer gRPC method.
 * @param baseUrl - GUARD_URL; when undefined every call fails Unavailable.
 * @param tls - optional mTLS material.
 */
export function createMcpIntrospector(
  baseUrl: string | undefined,
  tls?: IntrospectorTls,
): McpIntrospector {
  if (baseUrl === undefined) {
    return () => Promise.reject(new ConnectError('introspection_unavailable', Code.Unavailable));
  }
  const transport = createGrpcTransport({
    baseUrl,
    ...(tls === undefined ? {} : { nodeOptions: { cert: tls.cert, key: tls.key, ca: tls.ca } }),
  });
  const client = createClient(PolicyGuard, transport);
  return (req) => collectPages(client, req);
}
