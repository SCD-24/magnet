import type { IncomingMessage, ServerResponse } from 'node:http';
import { CreateFeedback } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { readJsonOr413 } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { z } from 'zod';
import { HTTP_CREATED, ULID, fail, invalidBody, invalidField, send } from './rooms-http.js';
import type { Outcome } from './rooms-http.js';

/** Path of the feedback report route (POST). */
export const FEEDBACK_PATH = '/v1/feedback';

/** Dependencies of the feedback report route. */
export interface FeedbackDeps {
  pool: pg.Pool;
}

/** Reports one user may file within an hour. */
export const FEEDBACK_HOURLY_LIMIT = 10;
const HTTP_TOO_MANY = 429;
/** Room for 5000 characters of text, all escaped, and the client facts. */
const MAX_BODY_BYTES = 49_152;

const id = z.string().regex(ULID, 'must be a ULID').optional();
/** Contract body; this service also requires the thread and agent ids to be ULIDs. */
const feedbackBody = CreateFeedback.extend({ threadId: id, agentId: id }).strict();

/** Serialises one user's submissions until commit, so concurrent ones cannot pass the limit. */
const LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('feedback:' || $1, 0))`;
/**
 * Seconds until the user's $2+1-th newest report is an hour old: a positive value means the limit
 * is reached; no row means fewer reports than the limit. Counted in the table, so it holds across
 * instances and restarts.
 */
const WAIT_SQL = `SELECT ceil(extract(epoch FROM created_at + interval '1 hour' - now()))::int AS wait
  FROM runtime.feedback_report WHERE user_id = $1 ORDER BY id DESC OFFSET $2 LIMIT 1`;
const INSERT_SQL = `INSERT INTO runtime.feedback_report
  (id, user_id, kind, text, thread_id, agent_id, client)
  VALUES ($1, $2, $3, $4, $5, $6, $7)`;

/**
 * Whether a request is the feedback report route.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isFeedbackRoute(method: string | undefined, path: string): boolean {
  return method === 'POST' && path === FEEDBACK_PATH;
}

/** The first field holding a NUL character, which Postgres cannot store. */
function nulField(body: CreateFeedback): string | undefined {
  if (body.text.includes('\0')) return 'text';
  return Object.values(body.client ?? {}).some((v) => v.includes('\0')) ? 'client' : undefined;
}

/** The client facts as stored: the path loses its query and fragment, which can carry a secret. */
function storedClient(client: CreateFeedback['client']): string | null {
  if (client === undefined) return null;
  const path = client.path?.replace(/[?#].*$/s, '');
  return JSON.stringify({ ...client, ...(path === undefined ? {} : { path }) });
}

async function insertWithinLimit(
  c: pg.PoolClient,
  userId: string,
  body: CreateFeedback,
): Promise<{ reportId: string } | { wait: number }> {
  await c.query(LOCK_SQL, [userId]);
  const params = [userId, FEEDBACK_HOURLY_LIMIT - 1];
  const wait = (await c.query<{ wait: number }>(WAIT_SQL, params)).rows[0]?.wait ?? 0;
  if (wait > 0) return { wait };
  const reportId = ulid();
  await c.query(INSERT_SQL, [
    ...[reportId, userId, body.kind, body.text],
    ...[body.threadId ?? null, body.agentId ?? null, storedClient(body.client)],
  ]);
  return { reportId };
}

const limited = (): Outcome =>
  fail(HTTP_TOO_MANY, 'rate_limited', 'too many feedback reports; try again later');

async function store(
  deps: FeedbackDeps,
  userId: string,
  body: CreateFeedback,
  res: ServerResponse,
): Promise<void> {
  const out = await withUserContext(deps.pool, userId, (c) => insertWithinLimit(c, userId, body));
  if ('reportId' in out) return send(res, { status: HTTP_CREATED, body: { id: out.reportId } });
  res.setHeader('Retry-After', String(out.wait));
  send(res, limited());
}

/**
 * Handle POST /v1/feedback: file the caller's report and answer 201 `{id}`; 429 with
 * `Retry-After` after {@link FEEDBACK_HOURLY_LIMIT} reports within an hour. The text is never
 * logged.
 * @param deps - database pool.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param res - response.
 */
export async function createFeedback(
  deps: FeedbackDeps,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return;
  const parsed = feedbackBody.safeParse(raw);
  if (!parsed.success) return send(res, invalidBody(parsed.error));
  const nul = nulField(parsed.data);
  if (nul !== undefined) return send(res, invalidField(nul, 'must not contain a NUL character'));
  await store(deps, userId, parsed.data, res);
}

/**
 * The feedback report handler for a request, or null when the request is not the route.
 * @param deps - database pool.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 */
export function dispatchFeedback(
  deps: FeedbackDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  return isFeedbackRoute(req.method, path) ? createFeedback(deps, userId, req, res) : null;
}
