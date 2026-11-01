import type { IncomingMessage, ServerResponse } from 'node:http';
import { CreateRoutine, UpdateRoutine } from '@magnet/api-contract';
import {
  MAX_ROUTINE_PROMPT_BYTES,
  RoutineStoreError,
  createRoutine,
  deleteRoutine,
  listRoutines,
  updateRoutine,
  withUserContext,
} from '@magnet/db';
import type { RoutinePatch } from '@magnet/db';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { z } from 'zod';
import { ULID, parsePaging } from './paging.js';
import { readRuns } from './routine-runs.js';

/** Path of the per-agent routines collection; capture 1 is the agent id (GET list, POST create). */
export const AGENT_ROUTINES_PATH = /^\/v1\/agents\/([^/]+)\/routines$/;
/** Path of one routine; capture 1 is the routine id (PATCH update, DELETE). */
export const ROUTINE_PATH = /^\/v1\/routines\/([^/]+)$/;
/** Path of one routine's run history; capture 1 is the routine id (GET). */
export const ROUTINE_RUNS_PATH = /^\/v1\/routines\/([^/]+)\/runs$/;
/** Dependencies of the routines endpoints. */
export interface RoutinesDeps {
  pool: pg.Pool;
}

interface Outcome {
  status: number;
  body?: unknown;
}

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
/** Prompt up to 16384 characters, each up to 4 bytes of UTF-8, plus the other fields. */
const MAX_BODY_BYTES = 80_000;

/** Update body: the contract's editable fields plus the optional version the caller last saw. */
const updateBody = UpdateRoutine.extend({
  expected_version: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});
type Update = z.infer<typeof updateBody>;

/**
 * Whether a request is one of the routines routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isRoutineRoute(method: string | undefined, path: string): boolean {
  if (AGENT_ROUTINES_PATH.test(path)) return method === 'GET' || method === 'POST';
  if (ROUTINE_RUNS_PATH.test(path)) return method === 'GET';
  return ROUTINE_PATH.test(path) && (method === 'PATCH' || method === 'DELETE');
}

const fail = (
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Outcome => ({ status, body: { ...extra, code, message } });

const routineNotFound = (): Outcome => fail(HTTP_NOT_FOUND, 'not_found', 'routine not found');
const invalidId = (what: string): Outcome =>
  fail(HTTP_BAD_REQUEST, 'invalid_id', `invalid ${what} id`);

function invalidBody(error: z.ZodError): Outcome {
  const fields: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const key = issue.path.length > 0 ? issue.path.map(String).join('.') : 'body';
    (fields[key] ??= []).push(issue.message);
  }
  const detail = Object.keys(fields).join(', ');
  return fail(HTTP_BAD_REQUEST, 'invalid_argument', `invalid fields: ${detail}`, { fields });
}

function invalidField(field: string, message: string): Outcome {
  return invalidBody(new z.ZodError([{ code: z.ZodIssueCode.custom, path: [field], message }]));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    return undefined;
  }
}

/** Map a store failure to the API's error body; anything else is rethrown. */
function storeFailure(err: unknown): Outcome {
  if (!(err instanceof RoutineStoreError)) throw err;
  const { code, message, detail } = err;
  if (code === 'invalid') return invalidField(detail.field ?? 'body', message);
  if (code === 'limit') return fail(HTTP_CONFLICT, 'routine_limit', message);
  if (code === 'conflict') {
    return fail(HTTP_CONFLICT, 'version_conflict', message, { routine: detail.routine });
  }
  return fail(HTTP_NOT_FOUND, 'not_found', message);
}

async function guarded(run: () => Promise<Outcome>): Promise<Outcome> {
  try {
    return await run();
  } catch (err) {
    return storeFailure(err);
  }
}

async function list(
  deps: RoutinesDeps,
  userId: string,
  agentId: string,
  q: URLSearchParams,
): Promise<Outcome> {
  if (!ULID.test(agentId)) return invalidId('agent');
  const paging = parsePaging(q);
  if ('status' in paging) return paging;
  const { after, limit } = paging;
  return guarded(() =>
    withUserContext(deps.pool, userId, async (c): Promise<Outcome> => {
      const routines = await listRoutines(c, { userId, agentId, after: after ?? undefined, limit });
      const last = routines[routines.length - 1];
      const nextAfter = routines.length === limit && last !== undefined ? last.id : null;
      return { status: HTTP_OK, body: { routines, nextAfter } };
    }),
  );
}

async function listRuns(
  deps: RoutinesDeps,
  userId: string,
  rid: string,
  q: URLSearchParams,
): Promise<Outcome> {
  if (!ULID.test(rid)) return invalidId('routine');
  const paging = parsePaging(q);
  if ('status' in paging) return paging;
  const { after, limit } = paging;
  return withUserContext(deps.pool, userId, async (c): Promise<Outcome> => {
    const page = await readRuns(c, userId, rid, after, limit);
    return page === null ? routineNotFound() : { status: HTTP_OK, body: page };
  });
}

/** Validate a create body for the agent in the path (the body's agent_id is optional). */
function parseCreate(agentId: string, raw: unknown): Outcome | { value: CreateRoutine } {
  const bodyAgent = (raw as { agent_id?: unknown } | null)?.agent_id;
  if (bodyAgent !== undefined && bodyAgent !== agentId) {
    return invalidField('agent_id', 'agent_id must match the agent in the path');
  }
  const withAgent = typeof raw === 'object' && raw !== null ? { ...raw, agent_id: agentId } : raw;
  const parsed = CreateRoutine.safeParse(withAgent);
  if (!parsed.success) return invalidBody(parsed.error);
  if (Buffer.byteLength(parsed.data.prompt) > MAX_ROUTINE_PROMPT_BYTES) {
    return invalidField(
      'prompt',
      `prompt must be at most ${String(MAX_ROUTINE_PROMPT_BYTES)} bytes`,
    );
  }
  return { value: parsed.data };
}

async function insert(c: pg.PoolClient, userId: string, v: CreateRoutine): Promise<Outcome> {
  const routine = await createRoutine(c, {
    userId,
    agentId: v.agent_id,
    name: v.name,
    kind: v.kind,
    cron: v.cron ?? null,
    timezone: v.timezone,
    eventFilter: v.event_filter ?? null,
    prompt: v.prompt,
    enabled: v.enabled,
    promptAuthor: 'user',
  });
  return { status: HTTP_CREATED, body: routine };
}

async function create(
  deps: RoutinesDeps,
  userId: string,
  agentId: string,
  req: IncomingMessage,
): Promise<Outcome> {
  if (!ULID.test(agentId)) return invalidId('agent');
  const parsed = parseCreate(agentId, await readBody(req));
  if (!('value' in parsed)) return parsed;
  const { value } = parsed;
  return guarded(() => withUserContext(deps.pool, userId, (c) => insert(c, userId, value)));
}

/** Convert the API's snake_case patch to the store's, leaving absent fields absent. */
function toStorePatch(patch: Update): RoutinePatch {
  const { event_filter: eventFilter, ...rest } = patch;
  return eventFilter === undefined ? rest : { ...rest, eventFilter };
}

async function update(
  deps: RoutinesDeps,
  userId: string,
  routineId: string,
  req: IncomingMessage,
): Promise<Outcome> {
  if (!ULID.test(routineId)) return invalidId('routine');
  const parsed = updateBody.safeParse(await readBody(req));
  if (!parsed.success) return invalidBody(parsed.error);
  const { expected_version: expected, ...patch } = parsed.data;
  if (Object.keys(patch).length === 0) {
    return fail(HTTP_BAD_REQUEST, 'invalid_argument', 'no fields to update');
  }
  const input = { userId, routineId, patch: toStorePatch(patch), promptAuthor: 'user' as const };
  const withVersion = expected === undefined ? input : { ...input, expectedVersion: expected };
  return guarded(() =>
    withUserContext(deps.pool, userId, async (c): Promise<Outcome> => ({
      status: HTTP_OK,
      body: await updateRoutine(c, withVersion),
    })),
  );
}

async function remove(deps: RoutinesDeps, userId: string, routineId: string): Promise<Outcome> {
  if (!ULID.test(routineId)) return invalidId('routine');
  return guarded(() =>
    withUserContext(deps.pool, userId, async (c): Promise<Outcome> => {
      await deleteRoutine(c, { userId, routineId });
      return { status: HTTP_NO_CONTENT };
    }),
  );
}

function send(res: ServerResponse, out: Outcome): void {
  if (out.status === HTTP_NO_CONTENT) {
    res.writeHead(HTTP_NO_CONTENT);
    res.end();
  } else if (out.status >= HTTP_BAD_REQUEST) {
    const { code, message, ...extra } = out.body as { code: string; message: string };
    sendError(res, out.status, code, message, extra);
  } else {
    sendJson(res, out.status, out.body);
  }
}

/**
 * Handle the routines routes: GET and POST /v1/agents/:id/routines, PATCH and DELETE
 * /v1/routines/:id, GET /v1/routines/:id/runs. Every query runs under the caller's tenant
 * context, so another user's agent or routine is indistinguishable from a missing one (404).
 * @param deps - database pool.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param q - query parameters.
 * @param res - response.
 */
export async function handleRoutines(
  deps: RoutinesDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  const collection = AGENT_ROUTINES_PATH.exec(path);
  if (collection !== null) {
    const agentId = collection[1] ?? '';
    const post = req.method === 'POST';
    return send(
      res,
      await (post ? create(deps, userId, agentId, req) : list(deps, userId, agentId, q)),
    );
  }
  const runs = ROUTINE_RUNS_PATH.exec(path);
  if (runs !== null) return send(res, await listRuns(deps, userId, runs[1] ?? '', q));
  const routineId = ROUTINE_PATH.exec(path)?.[1] ?? '';
  const del = req.method === 'DELETE';
  send(res, await (del ? remove(deps, userId, routineId) : update(deps, userId, routineId, req)));
}
