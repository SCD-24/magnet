import { HTTP_FORBIDDEN } from '@magnet/service-kit';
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

export const QUESTION_TYPES_SQL = "('question.asked', 'question.answered', 'question.expired')";

export const QUESTION_ANSWER_PATH = /^\/v1\/questions\/([^/]+)\/answer$/;

export interface QuestionsDeps {
  pool: pg.Pool;
  now?: (() => number) | undefined;
}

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

interface QuestionState {
  asked: QuestionAskedPayload | undefined;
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

function againOutcome(stored: string[], requested: string[]): Outcome {
  return sameSet(stored, [...new Set(requested)]) ? done() : conflict();
}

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

export function isQuestionRoute(method: string | undefined, path: string): boolean {
  return method === 'POST' && QUESTION_ANSWER_PATH.test(path);
}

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
