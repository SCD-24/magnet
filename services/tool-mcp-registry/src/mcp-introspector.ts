import { createHash } from 'node:crypto';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { PolicyGuard } from '@magnet/guard-proto';

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: unknown;
  annotations?: unknown;
}

export interface IntrospectRequest {
  userId: string;
  url: string;
  authMethod: string;
  credentialHandle: string;
}

export type McpIntrospector = (req: IntrospectRequest) => Promise<McpToolInfo[]>;

export interface IntrospectorTls {
  cert: string | Buffer;
  key: string | Buffer;
  ca: string | Buffer;
}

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

export function schemaHash(tools: readonly McpToolInfo[]): string {
  const sorted = tools
    .map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema ?? null }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return createHash('sha256').update(canonicalJson(sorted)).digest('hex');
}

export function sanitizeToolName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_');
}

const SUFFIX_HEX_CHARS = 8;

export function toolSlugs(names: readonly string[]): Map<string, string> {
  const raw = new Set(names);
  const count = new Map<string, number>();
  for (const name of raw) {
    const slug = sanitizeToolName(name);
    count.set(slug, (count.get(slug) ?? 0) + 1);
  }
  return new Map(
    [...raw].map((name) => {
      const slug = sanitizeToolName(name);
      const clash = slug !== name && (count.get(slug) ?? 0) > 1;
      const suffix = createHash('sha256').update(name).digest('hex').slice(0, SUFFIX_HEX_CHARS);
      return [name, clash ? `${slug}_${suffix}` : slug];
    }),
  );
}

export function mcpToolId(
  serverId: string,
  name: string,
  slugs?: ReadonlyMap<string, string>,
): string {
  return `mcp_${serverId}_${slugs?.get(name) ?? sanitizeToolName(name)}`;
}

const MAX_PAGES = 10;

function invalid(): ConnectError {
  return new ConnectError('MCP server returned an invalid tool list', Code.FailedPrecondition);
}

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

export function toolIdsOf(
  serverId: string,
  tools: readonly { name: string }[],
  owners?: ReadonlyMap<string, string>,
) {
  const slugs = toolSlugs(tools.map((t) => t.name));
  return (name: string): string => {
    const id = mcpToolId(serverId, name, slugs);
    const owner = owners?.get(id);
    if (owner === undefined || owner === name) return id;
    const suffix = createHash('sha256').update(name).digest('hex').slice(0, SUFFIX_HEX_CHARS);
    return `${id}_${suffix}`;
  };
}
