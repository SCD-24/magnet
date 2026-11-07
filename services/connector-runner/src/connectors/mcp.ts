import { Code, ConnectError } from '@connectrpc/connect';
import { EgressAbortedError, EgressTimeoutError, ResponseTooLargeError } from '../egress-client.js';
import type { EgressResponse } from '../egress-client.js';
import type { Connector, ConnectorInput } from '../executor.js';
import { headerOf, proxyReason } from './egress-util.js';
import type { ExpectedFailure } from './egress-util.js';

/**
 * MCP revision sent as `mcp-protocol-version`. 2025-11-25 is the latest revision whose Streamable
 * HTTP transport makes sessions optional (stateless servers) while keeping the Guard's plain
 * JSON-RPC envelope valid; 2026-07-28 would require `_meta` protocol fields inside the signed body.
 */
export const MCP_PROTOCOL_VERSION = '2025-11-25';
const REQUEST_HEADERS: Record<string, string> = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'mcp-protocol-version': MCP_PROTOCOL_VERSION,
};
const SSE_CONTENT_TYPE = 'text/event-stream';
const SSE_DATA_PREFIX = 'data:';
const SSE_LINE_BREAK = /\r\n|\r|\n/;
const STATUS_BAD_REQUEST = 400;
const STATUS_UNAUTHORIZED = 401;
const STATUS_FORBIDDEN = 403;
const STATUS_NOT_FOUND = 404;
const STATUS_SUCCESS_MIN = 200;
const STATUS_SUCCESS_MAX = 299;
/** Statuses a session-only (stateful) server answers a session-less request with. */
const SESSION_REQUIRED_STATUSES = new Set([STATUS_BAD_REQUEST, STATUS_NOT_FOUND]);
const TOOLS_LIST = 'tools/list';
const TOOLS_CALL = 'tools/call';
const UPSTREAM_ABORTED_REASON = 'upstream_aborted';

type JsonObject = Record<string, unknown>;
interface Envelope {
  id: string | number;
  method: typeof TOOLS_LIST | typeof TOOLS_CALL;
}
/** `tools/call` result as returned to the model. */
export interface McpCallResult {
  isError: boolean;
  text: string;
  droppedParts: number;
  structuredContent?: unknown;
}
/** `tools/list` page; a contract with the Guard's introspect handler and the registry. */
export interface McpListResult {
  tools: { name: string; description: unknown; inputSchema: unknown; annotations: unknown }[];
  nextCursor?: string;
}

function isObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFailure(v: unknown): v is ExpectedFailure {
  return isObject(v) && typeof v.error === 'string';
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The request's id and method, read for comparison only; the bytes are sent unchanged. */
function parseEnvelope(body: Uint8Array): Envelope {
  const parsed = parseJson(new TextDecoder().decode(body));
  const ok =
    isObject(parsed) &&
    (typeof parsed.id === 'string' || typeof parsed.id === 'number') &&
    (parsed.method === TOOLS_LIST || parsed.method === TOOLS_CALL);
  if (!ok) throw new ConnectError('invalid mcp request body', Code.InvalidArgument);
  return { id: parsed.id as Envelope['id'], method: parsed.method as Envelope['method'] };
}

async function post(input: ConnectorInput): Promise<EgressResponse | ExpectedFailure> {
  try {
    return await input.egressFetch(input.destination, {
      method: 'POST',
      body: input.requestBody,
      headers: REQUEST_HEADERS,
    });
  } catch (e) {
    if (e instanceof ResponseTooLargeError || e instanceof EgressTimeoutError) {
      return { error: e.reason };
    }
    if (e instanceof EgressAbortedError) return { error: UPSTREAM_ABORTED_REASON };
    throw new ConnectError('egress_unavailable', Code.Unavailable);
  }
}

function statusFailure(res: EgressResponse): ExpectedFailure | undefined {
  if (res.status === STATUS_UNAUTHORIZED) return { error: 'connection_needs_attention' };
  const reason = res.status === STATUS_FORBIDDEN ? proxyReason(res.body) : undefined;
  if (reason !== undefined) return { error: `egress_${reason}` };
  if (SESSION_REQUIRED_STATUSES.has(res.status)) return { error: 'mcp_protocol_unsupported' };
  if (res.status < STATUS_SUCCESS_MIN || res.status > STATUS_SUCCESS_MAX) {
    return { error: `upstream_${String(res.status)}` };
  }
  return undefined;
}

/** The `data` payload of each SSE event (multi-line data joined with `\n`). */
function sseData(text: string): string[] {
  const events: string[] = [];
  let data: string[] = [];
  for (const line of text.split(SSE_LINE_BREAK)) {
    if (line === '') {
      if (data.length > 0) events.push(data.join('\n'));
      data = [];
    } else if (line.startsWith(SSE_DATA_PREFIX)) {
      data.push(line.slice(SSE_DATA_PREFIX.length).replace(/^ /, ''));
    }
  }
  if (data.length > 0) events.push(data.join('\n'));
  return events;
}

function asList(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  return v === undefined ? [] : [v];
}

/** JSON-RPC messages of a JSON or SSE response, or undefined when a JSON body is unparseable. */
function messagesOf(res: EgressResponse): unknown[] | undefined {
  const text = res.body.toString('utf8');
  const type = (headerOf(res, 'content-type') ?? '').toLowerCase();
  if (type.startsWith(SSE_CONTENT_TYPE)) return sseData(text).flatMap((d) => asList(parseJson(d)));
  const parsed = parseJson(text);
  return parsed === undefined ? undefined : asList(parsed);
}

function rpcError(error: JsonObject): ExpectedFailure & { code?: number; message?: string } {
  return {
    error: 'mcp_rpc_error',
    ...(typeof error.code === 'number' ? { code: error.code } : {}),
    ...(typeof error.message === 'string' ? { message: error.message } : {}),
  };
}

/**
 * The result of the response whose id equals the request's. A server-to-client request (a message
 * with `method` and `id`) is never answered: the execution token is single-use.
 */
function pickResult(
  messages: unknown[],
  id: Envelope['id'],
): { result: JsonObject } | ExpectedFailure {
  const objects = messages.filter(isObject);
  if (objects.some((m) => typeof m.method === 'string' && 'id' in m)) {
    return { error: 'mcp_server_request_refused' };
  }
  const match = objects.find((m) => !('method' in m) && m.id === id);
  if (match === undefined) return { error: 'mcp_response_missing' };
  if (isObject(match.error)) return rpcError(match.error);
  return isObject(match.result) ? { result: match.result } : { error: 'mcp_response_invalid' };
}

function isTextPart(part: unknown): part is { type: 'text'; text: string } {
  return isObject(part) && part.type === 'text' && typeof part.text === 'string';
}

function mapCall(result: JsonObject): McpCallResult {
  const content = Array.isArray(result.content) ? (result.content as unknown[]) : [];
  const texts = content.filter(isTextPart).map((p) => p.text);
  const out: McpCallResult = {
    isError: result.isError === true,
    text: texts.join('\n'),
    droppedParts: content.length - texts.length,
  };
  if ('structuredContent' in result) out.structuredContent = result.structuredContent;
  return out;
}

function mapList(result: JsonObject): McpListResult {
  const raw = Array.isArray(result.tools) ? (result.tools as unknown[]) : [];
  const tools = raw
    .filter((t): t is JsonObject => isObject(t) && typeof t.name === 'string')
    .map((t) => ({
      name: t.name as string,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
    }));
  const next = result.nextCursor;
  return typeof next === 'string' && next !== '' ? { tools, nextCursor: next } : { tools };
}

/**
 * Create the MCP connector for user-registered remote MCP servers (stateless Streamable HTTP).
 * It POSTs the Guard-signed JSON-RPC body unchanged to the destination through the egress proxy,
 * takes the response with the request's id from a JSON or SSE reply, and maps `tools/call` and
 * `tools/list` results. Expected failures are `{error}` results. Never logs bodies or tokens.
 * @returns the connector.
 */
export function createMcpConnector(): Connector {
  return {
    async execute(input) {
      const envelope = parseEnvelope(input.requestBody);
      const res = await post(input);
      if (isFailure(res)) return res;
      const failure = statusFailure(res);
      if (failure !== undefined) return failure;
      const messages = messagesOf(res);
      if (messages === undefined) return { error: 'mcp_response_invalid' };
      const picked = pickResult(messages, envelope.id);
      if (!('result' in picked)) return picked;
      return envelope.method === TOOLS_LIST ? mapList(picked.result) : mapCall(picked.result);
    },
  };
}
