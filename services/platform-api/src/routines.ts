import type { IncomingMessage, ServerResponse } from 'node:http';
import { CreateRoutine, UpdateRoutine } from '@magnet/api-contract';
import type { Routine } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { nextFireAt } from '@magnet/runtime-contracts/schedule';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { z } from 'zod';
import { ULID, parsePaging } from './paging.js';
import { readRuns } from './routine-runs.js';

/** Path of the per-agent routines collection; capture 1 is the agent id (GET list, POST create). */
export const AGENT_ROUTINES_PATH = /^\/v1\/agents\/([^/]+)\/routines$/;
/** Path of one routine; capture 1 is the routine id (PATCH update, DELETE). */
export const ROUTINE_PATH = /^\/v1\/routines\/([^/]+)$/;
/** Path of one routine's run history; capture 1 is the routine id (GET). */
export const ROUTINE_RUNS_PATH = /^\/v1\/routines\/([^/]+)\/runs$/;
/** Maximum routines one user may own, across all their agents. */
export const MAX_ROUTINES_PER_USER = 20;

/** Dependencies of the routines endpoints. */
export interface RoutinesDeps {
  pool: pg.Pool;
}

/** A routine as the API returns it: the contract shape plus its version and next fire time. */
export type RoutineJson = Routine & {
  /** Opaque optimistic-concurrency token; changes on every update. Echo it as `expected_version`. */
  version: number;
  /** Next scheduled fire (ISO-8601 UTC); null for event routines and disabled routines. */
  next_fire_at: string | null;
};

interface RoutineRow {
  id: string;
  agent_id: string;
  name: string;
  kind: 'schedule' | 'event';
  cron: string | null;
  timezone: string;
  event_filter: Record<string, unknown> | null;
  prompt: string;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
  version: string;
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
/** The table caps a prompt at 16 KiB of UTF-8 (the contract only counts characters). */
const MAX_PROMPT_BYTES = 16_384;
const MICROS_PER_SECOND = 1_000_000;

const COLUMNS = `id, agent_id, name, kind, cron, timezone, event_filter, prompt, enabled,
  created_at, updated_at,
  (extract(epoch FROM updated_at) * ${String(MICROS_PER_SECOND)})::bigint AS version`;
const AGENT_OWNED_SQL = 'SELECT 1 FROM registry.agent WHERE id = $1 AND owner_id = $2';
const LIST_SQL = `SELECT ${COLUMNS} FROM scheduling.routine
  WHERE user_id = $1 AND agent_id = $2 AND ($3::text IS NULL OR id < $3)
  ORDER BY id DESC LIMIT $4`;
const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';
const COUNT_SQL = 'SELECT count(*)::int AS n FROM scheduling.routine WHERE user_id = $1';
const INSERT_SQL = `INSERT INTO scheduling.routine
  (id, user_id, agent_id, name, kind, cron, timezone, event_filter, prompt, enabled)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10) RETURNING ${COLUMNS}`;
const LOCK_ROW_SQL = `SELECT ${COLUMNS} FROM scheduling.routine
  WHERE id = $1 AND user_id = $2 FOR UPDATE`;
const UPDATE_SQL = `UPDATE scheduling.routine
  SET name = $3, cron = $4, timezone = $5, event_filter = $6::jsonb, prompt = $7, enabled = $8,
      updated_at = clock_timestamp()
  WHERE id = $1 AND user_id = $2 RETURNING ${COLUMNS}`;
const DELETE_SQL = 'DELETE FROM scheduling.routine WHERE id = $1 AND user_id = $2';

/** Update body: the contract's editable fields plus the optional version the caller last saw. */
const updateBody = UpdateRoutine.extend({
  expected_version: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});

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

const agentNotFound = (): Outcome => fail(HTTP_NOT_FOUND, 'not_found', 'agent not found');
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

function fireTime(row: RoutineRow, now: Date): string | null {
  if (row.kind !== 'schedule' || !row.enabled || row.cron === null) return null;
  try {
    return nextFireAt(`CRON_TZ=${row.timezone} ${row.cron}`, now).toISOString();
  } catch {
    return null;
  }
}

/**
 * Serialize a stored routine to the public snake_case JSON shape.
 * @param row - routine row.
 * @param now - instant the next fire time is computed after.
 */
function toJson(row: RoutineRow, now: Date): RoutineJson {
  return {
    id: row.id,
    agent_id: row.agent_id,
    name: row.name,
    kind: row.kind,
    cron: row.cron,
    timezone: row.timezone,
    event_filter: row.event_filter,
    prompt: row.prompt,
    enabled: row.enabled,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    version: Number(row.version),
    next_fire_at: fireTime(row, now),
  };
}

const jsonOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : JSON.stringify(value);

async function ownsAgent(c: pg.PoolClient, userId: string, agentId: string): Promise<boolean> {
  const r = await c.query(AGENT_OWNED_SQL, [agentId, userId]);
  return (r.rowCount ?? 0) > 0;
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
  return withUserContext(deps.pool, userId, async (c): Promise<Outcome> => {
    if (!(await ownsAgent(c, userId, agentId))) return agentNotFound();
    const rows = await c.query<RoutineRow>(LIST_SQL, [userId, agentId, after, limit]);
    const now = new Date();
    const last = rows.rows[rows.rows.length - 1];
    const nextAfter = rows.rows.length === limit && last !== undefined ? last.id : null;
    const routines = rows.rows.map((r) => toJson(r, now));
    return { status: HTTP_OK, body: { routines, nextAfter } };
  });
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
  if (Buffer.byteLength(parsed.data.prompt) > MAX_PROMPT_BYTES) {
    return invalidField('prompt', 'prompt must be at most 16384 bytes');
  }
  return { value: parsed.data };
}

async function insert(c: pg.PoolClient, userId: string, v: CreateRoutine): Promise<Outcome> {
  if (!(await ownsAgent(c, userId, v.agent_id))) return agentNotFound();
  // Serialise a user's creates so the limit cannot be exceeded by concurrent requests.
  await c.query(LOCK_SQL, [userId]);
  const count = await c.query<{ n: number }>(COUNT_SQL, [userId]);
  if ((count.rows[0]?.n ?? 0) >= MAX_ROUTINES_PER_USER) {
    const message = `at most ${String(MAX_ROUTINES_PER_USER)} routines per user`;
    return fail(HTTP_CONFLICT, 'routine_limit', message);
  }
  const params = [ulid(), userId, v.agent_id, v.name, v.kind, v.cron ?? null, v.timezone];
  const inserted = await c.query<RoutineRow>(INSERT_SQL, [
    ...params,
    jsonOrNull(v.event_filter),
    v.prompt,
    v.enabled,
  ]);
  const row = inserted.rows[0];
  if (row === undefined) throw new Error('routine insert returned no row');
  return { status: HTTP_CREATED, body: toJson(row, new Date()) };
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
  return withUserContext(deps.pool, userId, (c) => insert(c, userId, value));
}

type Update = z.infer<typeof updateBody>;

/** Merge a patch over the stored row, or return the 400 when the result is not a valid routine. */
function merged(row: RoutineRow, patch: Update): Outcome | { next: RoutineRow } {
  const next: RoutineRow = {
    ...row,
    name: patch.name ?? row.name,
    cron: patch.cron === undefined ? row.cron : patch.cron,
    timezone: patch.timezone ?? row.timezone,
    event_filter: patch.event_filter === undefined ? row.event_filter : patch.event_filter,
    prompt: patch.prompt ?? row.prompt,
    enabled: patch.enabled ?? row.enabled,
  };
  if (next.kind === 'schedule' && next.cron === null) {
    return invalidField('cron', 'cron is required for a schedule routine');
  }
  if (next.kind === 'event' && next.event_filter === null) {
    return invalidField('event_filter', 'event_filter is required for an event routine');
  }
  if (Buffer.byteLength(next.prompt) > MAX_PROMPT_BYTES) {
    return invalidField('prompt', 'prompt must be at most 16384 bytes');
  }
  return { next };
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
  const target = { routineId, expected };
  return withUserContext(deps.pool, userId, (c) => apply(c, userId, target, patch));
}

async function apply(
  c: pg.PoolClient,
  userId: string,
  target: { routineId: string; expected: number | undefined },
  patch: Update,
): Promise<Outcome> {
  const found = await c.query<RoutineRow>(LOCK_ROW_SQL, [target.routineId, userId]);
  const row = found.rows[0];
  if (row === undefined) return routineNotFound();
  if (target.expected !== undefined && target.expected !== Number(row.version)) {
    const extra = { routine: toJson(row, new Date()) };
    return fail(HTTP_CONFLICT, 'version_conflict', 'routine was changed; reload it', extra);
  }
  const result = merged(row, patch);
  if (!('next' in result)) return result;
  return save(c, userId, result.next);
}

async function save(c: pg.PoolClient, userId: string, n: RoutineRow): Promise<Outcome> {
  const params = [n.id, userId, n.name, n.cron, n.timezone];
  const saved = await c.query<RoutineRow>(UPDATE_SQL, [
    ...params,
    jsonOrNull(n.event_filter),
    n.prompt,
    n.enabled,
  ]);
  const out = saved.rows[0];
  if (out === undefined) return routineNotFound();
  return { status: HTTP_OK, body: toJson(out, new Date()) };
}

async function remove(deps: RoutinesDeps, userId: string, routineId: string): Promise<Outcome> {
  if (!ULID.test(routineId)) return invalidId('routine');
  return withUserContext(deps.pool, userId, async (c): Promise<Outcome> => {
    const r = await c.query(DELETE_SQL, [routineId, userId]);
    return (r.rowCount ?? 0) > 0 ? { status: HTTP_NO_CONTENT } : routineNotFound();
  });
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
