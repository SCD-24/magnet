import { createHash } from 'node:crypto';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { McpIntrospection } from '@magnet/guard-proto';

/** A tool as exposed by a remote MCP server. */
export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: unknown;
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

/** mTLS material for the connector-runner channel. */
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

function parseInputSchema(bytes: Uint8Array): unknown {
  if (bytes.length === 0) return {};
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new ConnectError('MCP server returned an invalid input schema', Code.FailedPrecondition);
  }
}

/**
 * Create an introspector backed by connector-runner's McpIntrospection gRPC service.
 * @param baseUrl - CONNECTOR_RUNNER_GRPC_URL; when undefined every call fails Unavailable.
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
  const client = createClient(McpIntrospection, transport);
  return async (req) => {
    const res = await client.listMcpTools(req);
    return res.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: parseInputSchema(t.inputSchemaJson),
    }));
  };
}
