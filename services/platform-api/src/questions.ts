import type { IncomingMessage, ServerResponse } from 'node:http';
import { AnswerQuestionRequest } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, questionAskedPayloadSchema } from '@magnet/runtime-contracts';
import type { QuestionAnsweredPayload, QuestionAskedPayload } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';
import {
  HTTP_CONFLICT,
  HTTP_NO_CONTENT,
  HTTP_NOT_FOUND,
  ULID,
  fail,
  invalidBody,
  invalidField,
  invalidId,
  readBody,
  send,
} from './rooms-http.js';
import type { Outcome } from './rooms-http.js';

/**
 * The three question.* event types as an SQL `IN` list, spelled out: the partial indexes of 0233
 * (re-created by 0236) and event_log.thread_event_ids name exactly these types, and a query can use
 * an index only when its type test implies the index predicate. A later question.* type is
 * therefore in no index or history until it is added here, in a migration and in EVENT_TYPES.
 */
export const QUESTION_TYPES_SQL = "('question.asked', 'question.answered', 'question.expired')";

/** Path of an answer to an agent's question; capture 1 is the question id. */
export const QUESTION_ANSWER_PATH = /^\/v1\/questions\/([^/]+)\/answer$/;

/** Dependencies of the question answer endpoint. */
export interface QuestionsDeps {
  pool: pg.Pool;
  /** Clock in epoch milliseconds, for the expiry check (tests). */
  now?: (() => number) | undefined;
}

const HTTP_FORBIDDEN = 403;

/**
 * Every question.* event of one question of the caller's. The caller's user_id is part of the
 * query as well as of row-level security, and the partial index of 0233 serves it.
 */
const QUESTION_SQL = `SELECT type, payload FROM event_log.event
  WHERE type IN ${QUESTION_TYPES_SQL} AND user_id = $2 AND payload->>'id' = $1
  ORDER BY id`;
const AGENT_OWNED_SQL = 'SELECT 1 FROM registry.agent WHERE id = $1 AND owner_id = $2';
const ROOM_SQL = 'SELECT 1 FROM runtime.room WHERE id = $1 AND user_id = $2';
const MEMBER_SQL = 'SELECT 1 FROM runtime.room_member WHERE room_id = $1 AND agent_id = $2';
const INSERT_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, 'question.answered', $4, now(), $5, 'platform-api', 'user')
  ON CONFLICT DO NOTHING`;

interface QuestionRow {
  type: string;
  payload: unknown;
}

/** What the caller's events say about one question. */
interface QuestionState {
  asked: QuestionAskedPayload | undefined;
  /** The option ids of the stored answer, when one exists. */
  answered: string[] | undefined;
  expired: boolean;
}

const notFound = (): Outcome => fail(HTTP_NOT_FOUND, 'not_found', 'question not found');
const forbidden = (): Outcome =>
  fail(HTTP_FORBIDDEN, 'forbidden', 'the question does not belong to this user');
const conflict = (): Outcome =>
  fail(HTTP_CONFLICT, 'already_answered', 'question already answered', {
    error: 'already_answered',
  });
const done = (): Outcome => ({ status: HTTP_NO_CONTENT });

function stringIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : [];
}

/** Fold a question's events (oldest first) into its state; a malformed asked event is ignored. */
function foldState(rows: QuestionRow[]): QuestionState {
  const state: QuestionState = { asked: undefined, answered: undefined, expired: false };
  for (const row of rows) {
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    if (row.type === EVENT_TYPES.questionAsked && state.asked === undefined) {
      const parsed = questionAskedPayloadSchema.safeParse(payload);
      if (parsed.success) state.asked = parsed.data;
    } else if (row.type === EVENT_TYPES.questionAnswered && state.answered === undefined) {
      state.answered = stringIds(payload['optionIds']);
    } else if (row.type === EVENT_TYPES.questionExpired) {
      state.expired = true;
    }
  }
  return state;
}

const sameSet = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((id) => b.includes(id));

/**
 * The chosen option ids in the question's own option order, or an error outcome: an id that is
 * not an option, or several ids for a single-choice question. Repeated ids count once.
 */
function chosen(asked: QuestionAskedPayload, requested: string[]): string[] | Outcome {
  const wanted = new Set(requested);
  const known = new Set(asked.options.map((o) => o.id));
  const unknown = [...wanted].filter((id) => !known.has(id));
  if (unknown.length > 0) return invalidField('optionIds', 'not an option of this question');
  if (asked.multiple !== true && wanted.size > 1) {
    return invalidField('optionIds', 'this question takes one option');
  }
  return asked.options.map((o) => o.id).filter((id) => wanted.has(id));
}

/** Whether the caller may answer for this agent in this thread: their agent, and in the room's members. */
async function mayAnswer(
  c: pg.PoolClient,
  userId: string,
  asked: QuestionAskedPayload,
): Promise<boolean> {
  const agent = await c.query(AGENT_OWNED_SQL, [asked.agentId, userId]);
  if (agent.rowCount === 0) return false;
  const room = await c.query(ROOM_SQL, [asked.threadId, userId]);
  if (room.rowCount === 0) return true;
  return (await c.query(MEMBER_SQL, [asked.threadId, asked.agentId])).rowCount !== 0;
}

/** How a repeat or racing answer is told: the stored answer decides and is never overwritten. */
function againOutcome(stored: string[], requested: string[]): Outcome {
  return sameSet(stored, [...new Set(requested)]) ? done() : conflict();
}

/**
 * Append the answer as the event-insert role (the grant lives on `platform_api_room_events`, which
 * nothing inherits); false when the question already has an answer. `SET LOCAL` ends with the
 * transaction, so this must be the last statement.
 */
async function recordAnswer(
  c: pg.PoolClient,
  userId: string,
  asked: QuestionAskedPayload,
  optionIds: string[],
): Promise<boolean> {
  const payload: QuestionAnsweredPayload = {
    id: asked.id,
    threadId: asked.threadId,
    agentId: asked.agentId,
    ...(asked.taskId === undefined ? {} : { taskId: asked.taskId }),
    optionIds,
  };
  await c.query('SET LOCAL ROLE platform_api_room_events');
  const params = [ulid(), asked.agentId, asked.taskId ?? null, JSON.stringify(payload), userId];
  return (await c.query(INSERT_SQL, params)).rowCount !== 0;
}

/** Outcome of the first attempt: a final one, or null when a racing answer won the insert. */
async function attempt(
  c: pg.PoolClient,
  userId: string,
  id: string,
  requested: string[],
  nowMs: number,
): Promise<Outcome | null> {
  const state = foldState((await c.query<QuestionRow>(QUESTION_SQL, [id, userId])).rows);
  const { asked } = state;
  if (asked === undefined) return notFound();
  if (state.answered !== undefined) return againOutcome(state.answered, requested);
  if (state.expired || new Date(asked.expiresAt).getTime() <= nowMs) return notFound();
  if (!(await mayAnswer(c, userId, asked))) return forbidden();
  const ids = chosen(asked, requested);
  if (!Array.isArray(ids)) return ids;
  return (await recordAnswer(c, userId, asked, ids)) ? done() : null;
}

/** After a lost race: the stored answer against this request. */
async function afterRace(
  c: pg.PoolClient,
  userId: string,
  id: string,
  requested: string[],
): Promise<Outcome> {
  const state = foldState((await c.query<QuestionRow>(QUESTION_SQL, [id, userId])).rows);
  if (state.asked === undefined || state.answered === undefined) return notFound();
  return againOutcome(state.answered, requested);
}

/**
 * Whether a request is the question answer route.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isQuestionRoute(method: string | undefined, path: string): boolean {
  return method === 'POST' && QUESTION_ANSWER_PATH.test(path);
}

/**
 * Handle POST /v1/questions/:id/answer `{optionIds}`: record the caller's answer to an agent's
 * option question as one question.answered event, which the stream and the thread history carry
 * to every open client. The question is found through the caller's own question.asked event (row
 * level security plus `user_id`), so an unknown question, another user's and an expired one
 * (past `expiresAt`, or a question.expired event) are all 404. The agent must be the caller's
 * and, for a room thread, a member of that room, else 403. Every option id must be an option and
 * a single-choice question takes one (400 `invalid_argument`). The first answer wins and is never
 * overwritten: repeating it answers 204 again and writes nothing, a different one is 409
 * `already_answered`.
 * @param deps - database pool and clock.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 */
export async function handleQuestionAnswer(
  deps: QuestionsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const id = QUESTION_ANSWER_PATH.exec(path)?.[1] ?? '';
  if (!ULID.test(id)) return send(res, invalidId('question'));
  const parsed = AnswerQuestionRequest.safeParse(await readBody(req));
  if (!parsed.success) return send(res, invalidBody(parsed.error));
  const { optionIds } = parsed.data;
  const nowMs = (deps.now ?? Date.now)();
  const first = await withUserContext(deps.pool, userId, (c) =>
    attempt(c, userId, id, optionIds, nowMs),
  );
  send(
    res,
    first ?? (await withUserContext(deps.pool, userId, (c) => afterRace(c, userId, id, optionIds))),
  );
}

/**
 * The question answer handler for a request, or null when the request is not the route.
 * @param deps - database pool and clock.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 */
export function dispatchQuestions(
  deps: QuestionsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  return isQuestionRoute(req.method, path)
    ? handleQuestionAnswer(deps, userId, req, path, res)
    : null;
}
