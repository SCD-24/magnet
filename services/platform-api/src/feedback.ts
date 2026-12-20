import type { IncomingMessage, ServerResponse } from 'node:http';
import { CreateFeedback } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { readJsonOr413 } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { z } from 'zod';
import { HTTP_CREATED, ULID, fail, invalidBody, invalidField, send } from './rooms-http.js';
import type { Outcome } from './rooms-http.js';

export const FEEDBACK_PATH = '/v1/feedback';

export interface FeedbackDeps {
  pool: pg.Pool;
}

export const FEEDBACK_HOURLY_LIMIT = 10;
const HTTP_TOO_MANY = 429;
const MAX_BODY_BYTES = 49_152;

const id = z.string().regex(ULID, 'must be a ULID').optional();
const feedbackBody = CreateFeedback.extend({ threadId: id, agentId: id }).strict();

const LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('feedback:' || $1, 0))`;
const WAIT_SQL = `SELECT ceil(extract(epoch FROM created_at + interval '1 hour' - now()))::int AS wait
  FROM runtime.feedback_report WHERE user_id = $1 ORDER BY id DESC OFFSET $2 LIMIT 1`;
const INSERT_SQL = `INSERT INTO runtime.feedback_report
  (id, user_id, kind, text, thread_id, agent_id, client)
  VALUES ($1, $2, $3, $4, $5, $6, $7)`;

export function isFeedbackRoute(method: string | undefined, path: string): boolean {
  return method === 'POST' && path === FEEDBACK_PATH;
}

function nulField(body: CreateFeedback): string | undefined {
  if (body.text.includes('\0')) return 'text';
  return Object.values(body.client ?? {}).some((v) => v.includes('\0')) ? 'client' : undefined;
}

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

export function dispatchFeedback(
  deps: FeedbackDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  return isFeedbackRoute(req.method, path) ? createFeedback(deps, userId, req, res) : null;
}
