import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  AGENT_MEMORY_MAX_PAGE_SIZE,
  CreateAgentMemory,
  PatchAgentMemory,
} from '@magnet/api-contract';
import type { AgentMemory, ListAgentMemoriesResponse } from '@magnet/api-contract';
import { MemoryRecordSchema } from '@magnet/guard-proto';
import type { Agents, MemoryAdmin, MemoryRecord } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type { z } from 'zod';
import { sendUpstreamError } from './upstream-errors.js';

/** Path of the collection endpoint (GET, POST); capture 1 is the agent id. */
export const AGENT_MEMORIES_PATH = /^\/v1\/agents\/([^/]+)\/memories$/;
/** Path of one memory (PATCH, DELETE); capture 1 is the agent id, capture 2 the memory id. */
export const AGENT_MEMORY_PATH = /^\/v1\/agents\/([^/]+)\/memories\/([^/]+)$/;

/** Dependencies of the agent memory endpoints. */
export interface AgentMemoryDeps {
  agents: Client<typeof Agents>;
  /** memory-engine client; absent when MEMORY_ENGINE_URL is unset (every memory route answers 503). */
  memoryAdmin?: Client<typeof MemoryAdmin> | undefined;
}

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const HTTP_UNAVAILABLE = 503;
/** Room for 2000 characters of content in the worst-case JSON escaping, plus the other keys. */
const MAX_BODY_BYTES = 16_384;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const POSITIVE_INT = /^\d+$/;

/**
 * Whether a request is one of the memory routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isAgentMemoryRoute(method: string | undefined, path: string): boolean {
  if (AGENT_MEMORIES_PATH.test(path)) return method === 'GET' || method === 'POST';
  return AGENT_MEMORY_PATH.test(path) && (method === 'PATCH' || method === 'DELETE');
}

/**
 * Serialize a MemoryAdmin record to the public snake_case JSON shape.
 * @param r - record from memory-engine.
 */
export function toMemoryJson(r: MemoryRecord): AgentMemory {
  return {
    id: r.id,
    kind: r.kind as AgentMemory['kind'],
    content: r.content,
    trust: r.trust as AgentMemory['trust'],
    source: r.source,
    version: r.version,
    created_at: r.createdAt,
    updated_at: r.updatedAt,
  };
}

interface Ctx {
  admin: Client<typeof MemoryAdmin>;
  userId: string;
  agentId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

const unavailable = (res: ServerResponse): void => {
  sendError(res, HTTP_UNAVAILABLE, 'memory_unavailable', 'memory unavailable');
};

/** Answer an upstream failure: mapped codes first, anything else as 503 / 502 memory_unavailable. */
function fail(res: ServerResponse, err: unknown): void {
  if (!(err instanceof ConnectError)) return sendUpstreamError(res, err, 'memory_unavailable');
  switch (err.code) {
    case Code.InvalidArgument:
      return sendError(res, HTTP_BAD_REQUEST, 'invalid_body', err.rawMessage);
    case Code.NotFound:
      return sendError(res, HTTP_NOT_FOUND, 'not_found', 'memory not found');
    case Code.ResourceExhausted:
      return sendError(res, HTTP_CONFLICT, 'memory_limit_reached', 'too many memories');
    case Code.Aborted:
      return conflict(res, err);
    default:
      return sendUpstreamError(res, err, 'memory_unavailable');
  }
}

/** 409 version_conflict, carrying the memory as it is now when memory-engine sent it. */
function conflict(res: ServerResponse, err: ConnectError): void {
  const [current] = err.findDetails(MemoryRecordSchema);
  const extra = current === undefined ? {} : { memory: toMemoryJson(current) };
  sendError(res, HTTP_CONFLICT, 'version_conflict', 'the memory changed; reload it', extra);
}

/** The agent is the caller's own iff the registry returns it (others' agents are NotFound). */
async function isOwnAgent(
  agents: Client<typeof Agents>,
  userId: string,
  agentId: string,
): Promise<boolean> {
  try {
    await agents.getAgent({ userId, agentId });
    return true;
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) return false;
    throw err;
  }
}

/** The parsed JSON body; undefined for malformed JSON, null after answering 413. */
async function readBody(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (!(err instanceof BodyTooLargeError)) return undefined;
    sendError(res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
    return null;
  }
}

/** Validate a body against a schema; answers 400 / 413 and returns undefined on failure. */
async function parseBody<T>(
  c: Ctx,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
): Promise<T | undefined> {
  const raw = await readBody(c.req, c.res);
  if (raw === null) return undefined;
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const fields = parsed.error.issues.flatMap((i) =>
    i.code === 'unrecognized_keys' ? i.keys : i.path.map(String),
  );
  const detail = fields.length > 0 ? [...new Set(fields)].join(', ') : 'body';
  sendError(c.res, HTTP_BAD_REQUEST, 'invalid_body', `invalid fields: ${detail}`);
  return undefined;
}

async function list(c: Ctx, q: URLSearchParams): Promise<void> {
  const limit = q.get('limit');
  if (limit !== null && (!POSITIVE_INT.test(limit) || Number(limit) < 1)) {
    return sendError(c.res, HTTP_BAD_REQUEST, 'invalid_body', 'invalid query parameters: limit');
  }
  const pageSize = Math.min(Number(limit ?? 0), AGENT_MEMORY_MAX_PAGE_SIZE);
  const page = await c.admin.listMemories({
    userId: c.userId,
    agentId: c.agentId,
    pageSize,
    pageToken: q.get('pageToken') ?? '',
  });
  const body: ListAgentMemoriesResponse = {
    items: page.items.map(toMemoryJson),
    ...(page.nextPageToken === '' ? {} : { nextPageToken: page.nextPageToken }),
  };
  sendJson(c.res, HTTP_OK, body);
}

async function create(c: Ctx): Promise<void> {
  const input = await parseBody(c, CreateAgentMemory);
  if (input === undefined) return;
  const record = await c.admin.createMemory({
    userId: c.userId,
    agentId: c.agentId,
    kind: input.kind,
    content: input.content,
  });
  sendJson(c.res, HTTP_CREATED, toMemoryJson(record));
}

async function patch(c: Ctx, memoryId: string): Promise<void> {
  const input = await parseBody(c, PatchAgentMemory);
  if (input === undefined) return;
  const record = await c.admin.updateMemory({
    userId: c.userId,
    agentId: c.agentId,
    memoryId,
    expectedVersion: input.expected_version,
    ...(input.kind === undefined ? {} : { kind: input.kind }),
    ...(input.content === undefined ? {} : { content: input.content }),
  });
  sendJson(c.res, HTTP_OK, toMemoryJson(record));
}

async function remove(c: Ctx, memoryId: string): Promise<void> {
  await c.admin.deleteMemory({ userId: c.userId, agentId: c.agentId, memoryId });
  c.res.writeHead(HTTP_NO_CONTENT).end();
}

async function run(c: Ctx, memoryId: string | undefined, q: URLSearchParams): Promise<void> {
  const method = c.req.method;
  if (memoryId !== undefined) return method === 'DELETE' ? remove(c, memoryId) : patch(c, memoryId);
  return method === 'POST' ? create(c) : list(c, q);
}

/** The ids in the path, or the message of the 400 when one is not a ULID. */
function pathIds(path: string): { agentId: string; memoryId: string | undefined } | string {
  const [, agentId = '', memoryId] =
    AGENT_MEMORY_PATH.exec(path) ?? AGENT_MEMORIES_PATH.exec(path) ?? [];
  if (!ULID.test(agentId)) return 'invalid agent id';
  if (memoryId !== undefined && !ULID.test(memoryId)) return 'invalid memory id';
  return { agentId, memoryId };
}

/**
 * Handle `GET|POST /v1/agents/:id/memories` and `PATCH|DELETE /v1/agents/:id/memories/:memoryId`:
 * list, add, edit and delete the private memories of one of the caller's agents through
 * memory-engine. 400 for bad ids or bodies, 404 for an unknown agent, one owned by another user,
 * or a memory that is not this agent's, 409 `version_conflict` (carrying the current memory) for
 * a stale `expected_version` and 409 `memory_limit_reached` at the per-agent cap, and 503
 * `memory_unavailable` when memory-engine is not configured or not reachable. POST answers 201,
 * PATCH 200, DELETE 204.
 * @param deps - registry agents client and MemoryAdmin client.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param q - query string: limit, pageToken (list).
 * @param res - response.
 */
async function handleAgentMemory(
  deps: AgentMemoryDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  if (deps.memoryAdmin === undefined) return unavailable(res);
  const ids = pathIds(path);
  if (typeof ids === 'string') return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', ids);
  const { agentId, memoryId } = ids;
  try {
    if (!(await isOwnAgent(deps.agents, userId, agentId))) {
      return sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
    }
  } catch (err) {
    return sendUpstreamError(res, err, 'registry_unavailable');
  }
  try {
    await run({ admin: deps.memoryAdmin, userId, agentId, req, res }, memoryId, q);
  } catch (err) {
    fail(res, err);
  }
}

/**
 * Route a request to the agent-memory handlers.
 * @param deps - registry agents client and MemoryAdmin client.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param q - query string.
 * @param res - response.
 * @returns the handler promise, or null when the request is not a memory route.
 */
export function dispatchAgentMemory(
  deps: AgentMemoryDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> | null {
  if (!isAgentMemoryRoute(req.method, path)) return null;
  return handleAgentMemory(deps, userId, req, path, q, res);
}
