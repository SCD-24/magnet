import type { IncomingMessage, ServerResponse } from 'node:http';
import { withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { z } from 'zod';
import { hasFreshStepUp } from './channels.js';
import { fail, invalidBody, readBody, send } from './rooms-http.js';
import type { Outcome } from './rooms-http.js';
import type { UserCache } from './user-cache.js';

/** Path of the account erasure request (POST files it, GET reads it, DELETE cancels it). */
export const ACCOUNT_ERASURE_PATH = '/v1/account/erasure';

/**
 * Whether an account in `erasure_pending` may use the route: exactly `GET` or `DELETE` of
 * {@link ACCOUNT_ERASURE_PATH}, so the user can read and cancel the request. `POST` is not
 * allowed (a request is already open) and no prefix or variant of the path matches.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isErasureGateRoute(method: string | undefined, path: string): boolean {
  return path === ACCOUNT_ERASURE_PATH && (method === 'GET' || method === 'DELETE');
}

/** Dependencies of the account erasure routes. */
export interface AccountErasureDeps {
  pool: pg.Pool;
  /**
   * EnsureUser cache of this replica. A POST or DELETE drops the user's entry after it commits,
   * so the next request sees the new status here at once; other replicas converge within
   * `USER_CACHE_TTL_MS` (30 s).
   */
  userCache?: Pick<UserCache, 'invalidateUser'> | undefined;
  /** Clock in epoch milliseconds, for the step-up age; defaults to `Date.now`. */
  now?: (() => number) | undefined;
  /** Receives one line per outcome: the event name only, never an id or an address. */
  logger?: Logger | undefined;
}

/** The authenticated caller as far as the erasure routes care (step-up claims). */
export interface AccountErasureCaller {
  userId: string;
  acr?: string | undefined;
  authTime?: number | undefined;
}

const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_MANY = 429;
const HTTP_UNAVAILABLE = 503;
const MS_PER_SEC = 1000;
/** The routes take no body field: a stray `user_id` or `grace_until` is refused, not used. */
const MAX_BODY_BYTES = 1024;
/** Requests one user may file in an hour (a cancel and a new request count again). */
export const ERASURE_HOURLY_LIMIT = 5;
const ROLE_SQL = 'SET LOCAL ROLE platform_api_erasure';
/** Serialises one user's requests until commit, so two concurrent ones cannot pass the limit. */
const LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('account_erasure:' || $1, 0))`;
/** Seconds until the user's $2+1-th newest request is an hour old; no row means under the limit. */
const WAIT_SQL = `SELECT ceil(extract(epoch FROM requested_at + interval '1 hour' - clock_timestamp()))::int
  AS wait FROM registry.erasure_request WHERE user_id = $1
  ORDER BY requested_at DESC OFFSET $2 LIMIT 1`;
/** The grace period and the times come from the column defaults (the database clock). */
const INSERT_SQL = `INSERT INTO registry.erasure_request (id, user_id, reauth_at)
  VALUES ($1, $2, to_timestamp($3::double precision))
  ON CONFLICT (user_id) WHERE state IN ('pending', 'running') DO NOTHING
  RETURNING id, grace_until`;
const OPEN_SQL = `SELECT id, state, grace_until FROM registry.erasure_request
  WHERE user_id = $1 AND state IN ('pending', 'running')`;
const CANCEL_SQL = `UPDATE registry.erasure_request SET state = 'cancelled', cancelled_at = clock_timestamp()
  WHERE user_id = $1 AND state = 'pending' RETURNING id, grace_until`;
const LATEST_SQL = `SELECT id, state, requested_at, grace_until, cancelled_at
  FROM registry.erasure_request WHERE user_id = $1 ORDER BY requested_at DESC, id DESC LIMIT 1`;
const EVENT_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, NULL, $2, $3, clock_timestamp(), $4, 'platform-api', 'user')`;

interface Row {
  id: string;
  state?: string;
  grace_until: Date;
  requested_at?: Date;
  cancelled_at?: Date | null;
}

const noBody = z.object({}).strict();

/**
 * Whether a request is an account erasure route.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isAccountErasureRoute(method: string | undefined, path: string): boolean {
  return (
    path === ACCOUNT_ERASURE_PATH && (method === 'POST' || method === 'GET' || method === 'DELETE')
  );
}

const stepUpRequired = (): Outcome => fail(HTTP_FORBIDDEN, 'step_up_required', 'step-up required');

/** Appends the audit event: the request id and `grace_until` only, no address and no path. */
async function record(c: pg.PoolClient, userId: string, type: string, row: Row): Promise<void> {
  const payload = { request_id: row.id, grace_until: row.grace_until.toISOString() };
  await c.query(EVENT_SQL, [ulid(), type, JSON.stringify(payload), userId]);
}

/** The caller's open request as a 409, or the seconds to wait when the hourly limit is reached. */
async function refusal(c: pg.PoolClient, userId: string): Promise<Outcome | undefined> {
  const open = (await c.query<Row>(OPEN_SQL, [userId])).rows[0];
  if (open !== undefined) {
    return fail(HTTP_CONFLICT, 'erasure_pending', 'an erasure request is already open', {
      grace_until: open.grace_until.toISOString(),
    });
  }
  const params = [userId, ERASURE_HOURLY_LIMIT - 1];
  const wait = (await c.query<{ wait: number }>(WAIT_SQL, params)).rows[0]?.wait;
  return wait !== undefined && wait > 0
    ? fail(HTTP_TOO_MANY, 'rate_limited', 'too many requests', { wait })
    : undefined;
}

async function create(
  c: pg.PoolClient,
  caller: AccountErasureCaller,
): Promise<Outcome & { event?: string }> {
  const { userId } = caller;
  await c.query(ROLE_SQL);
  await c.query(LOCK_SQL, [userId]);
  const refused = await refusal(c, userId);
  if (refused !== undefined) return refused;
  const made = (await c.query<Row>(INSERT_SQL, [ulid(), userId, caller.authTime])).rows[0];
  if (made === undefined) {
    return fail(HTTP_CONFLICT, 'erasure_pending', 'an erasure request is already open');
  }
  await record(c, userId, 'account.erasure_requested', made);
  return {
    status: HTTP_ACCEPTED,
    body: { id: made.id, grace_until: made.grace_until.toISOString() },
    event: 'account.erasure_requested',
  };
}

async function cancel(c: pg.PoolClient, userId: string): Promise<Outcome & { event?: string }> {
  await c.query(ROLE_SQL);
  const done = (await c.query<Row>(CANCEL_SQL, [userId])).rows[0];
  if (done === undefined) {
    return fail(HTTP_NOT_FOUND, 'no_pending_request', 'no pending erasure request');
  }
  await record(c, userId, 'account.erasure_cancelled', done);
  return {
    status: HTTP_OK,
    body: { id: done.id, state: 'cancelled' },
    event: 'account.erasure_cancelled',
  };
}

async function read(c: pg.PoolClient, userId: string): Promise<Outcome> {
  await c.query(ROLE_SQL);
  const row = (await c.query<Row>(LATEST_SQL, [userId])).rows[0];
  if (row === undefined) {
    return { status: HTTP_OK, body: { state: 'none', id: null, grace_until: null } };
  }
  return {
    status: HTTP_OK,
    body: {
      id: row.id,
      state: row.state,
      requested_at: row.requested_at?.toISOString(),
      grace_until: row.grace_until.toISOString(),
      cancelled_at: row.cancelled_at?.toISOString() ?? null,
    },
  };
}

/** Runs one request in the user's transaction; any failure fails closed with nothing written. */
async function run(
  deps: AccountErasureDeps,
  userId: string,
  work: (c: pg.PoolClient) => Promise<Outcome & { event?: string }>,
  res: ServerResponse,
): Promise<void> {
  let out: Outcome & { event?: string };
  try {
    out = await withUserContext(deps.pool, userId, work);
    // After the commit and before the answer: a request or cancel changes the status, so this
    // replica's cached `approved` answer goes and the user's next request reads afresh.
    if (out.event !== undefined) deps.userCache?.invalidateUser(userId);
  } catch (err) {
    // The outcome of a failed commit is unknown, so the entry goes too.
    deps.userCache?.invalidateUser(userId);
    // The error text can carry SQL and ids; the log line has the code only.
    const code = (err as { code?: string }).code ?? 'error';
    deps.logger?.error({ event: 'account.erasure_failed', code }, 'account erasure request failed');
    return send(res, fail(HTTP_UNAVAILABLE, 'erasure_unavailable', 'erasure is unavailable'));
  }
  if (out.event !== undefined && out.status < HTTP_BAD_REQUEST)
    deps.logger?.info({ event: out.event }, 'ok');
  if (out.status === HTTP_TOO_MANY) {
    res.setHeader('Retry-After', String((out.body as { wait: number }).wait));
  }
  send(res, out);
}

/**
 * Handle the account erasure routes. `POST` files a request after a fresh step-up: the server sets
 * `requested_at` and `grace_until` (14 days, the database clock) and takes no field from the body;
 * 202 `{id, grace_until}`, 409 `erasure_pending` while one is open, 429 over the hourly limit.
 * `DELETE` cancels the pending request (fresh step-up; 404 when none). `GET` answers the latest
 * request. Nothing is deleted or disabled by this slice. Another user's request is never visible:
 * every statement runs under the caller's tenant and the narrow `platform_api_erasure` role.
 * @param deps - database pool, clock and logger.
 * @param caller - authenticated caller with step-up claims.
 * @param req - request.
 * @param res - response.
 */
export async function handleAccountErasure(
  deps: AccountErasureDeps,
  caller: AccountErasureCaller,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { userId } = caller;
  if (req.method === 'GET') return run(deps, userId, (c) => read(c, userId), res);
  const nowS = Math.floor((deps.now ?? Date.now)() / MS_PER_SEC);
  if (!hasFreshStepUp(caller, nowS)) return send(res, stepUpRequired());
  const body = await readBody(req, MAX_BODY_BYTES);
  const parsed = body === undefined ? undefined : noBody.safeParse(body);
  if (parsed?.success === false) return send(res, invalidBody(parsed.error));
  if (req.method === 'DELETE') return run(deps, userId, (c) => cancel(c, userId), res);
  return run(deps, userId, (c) => create(c, caller), res);
}
