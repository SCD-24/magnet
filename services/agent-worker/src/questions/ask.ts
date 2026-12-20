import { lockTaskEnd, withUserContext } from '@magnet/db';
import {
  EVENT_TYPES,
  QUESTION_MAX_OPTIONS,
  questionAskedPayloadSchema,
} from '@magnet/runtime-contracts';
import type { QuestionAskedPayload } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';
import { EVENT_SOURCE, EVENT_TRUST } from '../activities/step-events.js';
import { ROOMS_ROLE_SQL, roomsQueries, ULID } from '../rooms/queries.js';

const MINUTE_MS = 60_000;
export const QUESTION_TTL_DEFAULT_MINUTES = 1440;
export const QUESTION_TTL_MAX_MINUTES = 10_080;

const USER_REQUESTER = 'user';

const ENDED_STATUSES: readonly string[] = ['done', 'failed', 'cancelled'];

const invalid = (what: string): string => `invalid: ${what}`;
export const QUESTION_NOT_AVAILABLE_TEXT = 'not_available: no question can be asked in this task';
export const QUESTION_CHANNEL_NOT_AVAILABLE_TEXT = `${QUESTION_NOT_AVAILABLE_TEXT}. Ask it in your reply instead.`;
export const QUESTION_FAILED_TEXT =
  'question_failed: the question could not be saved; try again later';
export const QUESTION_OPEN_LIMIT_TEXT =
  'limit_reached: this task already has an open question; wait for the answer';

const WRITER_ROLE_SQL = 'SET LOCAL ROLE agent_worker_writer';
const TASK_STATUS_SQL =
  'SELECT status, requested_by, parent_task_id FROM runtime.task WHERE id = $1 AND owner_agent_id = $2';
const IS_ROOM_SQL = 'SELECT 1 FROM runtime.room WHERE id = $1 AND user_id = $2';
const OPEN_COUNT_SQL = 'SELECT event_log.task_open_question_count($1, $2) AS n';
const EXPIRES_AT_SQL = 'SELECT event_log.question_expires_at($1) AS expires_at';
const INSERT_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, '${EVENT_TYPES.questionAsked}', $4, now(), $5, $6, $7)
  ON CONFLICT DO NOTHING`;

export interface QuestionScope {
  userId: string;
  agentId: string;
  taskId: string;
  threadId: string;
  requestId: string;
}

export interface QuestionDeps {
  pool: pg.Pool;
  now?: (() => number) | undefined;
}

export type AskOutcome =
  | { ok: true; result: { question_id: string; duplicate: boolean; expires_at?: string } }
  | { ok: false; text: string };

const refused = (text: string): AskOutcome => ({ ok: false, text });

interface Draft {
  question: unknown;
  options: unknown;
  multiple: unknown;
  ttlMinutes: unknown;
}

function draftOf(input: Record<string, unknown>): Draft {
  return {
    question: input['question'],
    options: input['options'],
    multiple: input['multiple'],
    ttlMinutes: input['ttl_minutes'],
  };
}

function ttlOf(value: unknown): number | string {
  if (value === undefined) return QUESTION_TTL_DEFAULT_MINUTES;
  const ok = typeof value === 'number' && Number.isInteger(value);
  if (ok && value >= 1 && value <= QUESTION_TTL_MAX_MINUTES) return value;
  return invalid(`ttl_minutes must be an integer from 1 to ${QUESTION_TTL_MAX_MINUTES}`);
}

function duplicateOptionText(payload: QuestionAskedPayload): string | undefined {
  const ids = payload.options.map((o) => o.id);
  return new Set(ids).size === ids.length ? undefined : invalid('option ids must be unique');
}

function payloadOf(
  input: Record<string, unknown>,
  scope: QuestionScope,
  nowMs: number,
): QuestionAskedPayload | string {
  const draft = draftOf(input);
  const ttl = ttlOf(draft.ttlMinutes);
  if (typeof ttl === 'string') return ttl;
  if (draft.multiple !== undefined && typeof draft.multiple !== 'boolean') {
    return invalid('multiple must be true or false');
  }
  const parsed = questionAskedPayloadSchema.safeParse({
    ...{ id: scope.requestId, threadId: scope.threadId, agentId: scope.agentId },
    taskId: scope.taskId,
    ...{ question: draft.question, options: draft.options },
    ...(draft.multiple === undefined ? {} : { multiple: draft.multiple }),
    expiresAt: new Date(nowMs + ttl * MINUTE_MS).toISOString(),
  });
  if (!parsed.success) {
    const where = parsed.error.issues[0]?.path.join('.') ?? 'input';
    return invalid(`${where} is missing or out of bounds (1 to ${QUESTION_MAX_OPTIONS} options)`);
  }
  return duplicateOptionText(parsed.data) ?? parsed.data;
}

function scopeIsValid(scope: QuestionScope): boolean {
  return [scope.userId, scope.agentId, scope.taskId, scope.threadId, scope.requestId].every((id) =>
    ULID.test(id),
  );
}

type ThreadKind = 'room' | 'chat' | 'refused';

async function threadKind(c: pg.PoolClient, scope: QuestionScope): Promise<ThreadKind> {
  await c.query(ROOMS_ROLE_SQL);
  const room = await c.query(IS_ROOM_SQL, [scope.threadId, scope.userId]);
  if (room.rowCount === 0) return 'chat';
  return (await roomsQueries.isMember(c, scope.userId, scope.agentId, scope.threadId))
    ? 'room'
    : 'refused';
}

async function taskOpen(
  c: pg.PoolClient,
  scope: QuestionScope,
  kind: ThreadKind,
): Promise<boolean> {
  const params = [scope.taskId, scope.agentId];
  const task = await c.query<TaskRow>(TASK_STATUS_SQL, params);
  const row = task.rows[0];
  if (row === undefined || ENDED_STATUSES.includes(row.status ?? '')) return false;
  if (kind === 'room') return true;
  return row.requested_by === USER_REQUESTER && row.parent_task_id === null;
}

interface TaskRow {
  status: string | null;
  requested_by: string | null;
  parent_task_id: string | null;
}

async function otherQuestionOpen(c: pg.PoolClient, scope: QuestionScope): Promise<boolean> {
  const open = await c.query<{ n: number }>(OPEN_COUNT_SQL, [scope.taskId, scope.requestId]);
  return (open.rows[0]?.n ?? 0) > 0;
}

async function storedExpiry(c: pg.PoolClient, scope: QuestionScope): Promise<string | undefined> {
  const res = await c.query<{ expires_at: string | null }>(EXPIRES_AT_SQL, [scope.requestId]);
  return res.rows[0]?.expires_at ?? undefined;
}

async function replay(c: pg.PoolClient, scope: QuestionScope): Promise<AskOutcome> {
  const expiresAt = await storedExpiry(c, scope);
  const result = { question_id: scope.requestId, duplicate: true };
  return {
    ok: true,
    result: expiresAt === undefined ? result : { ...result, expires_at: expiresAt },
  };
}

async function write(
  c: pg.PoolClient,
  scope: QuestionScope,
  payload: QuestionAskedPayload,
): Promise<boolean> {
  const row = [ulid(), scope.agentId, scope.taskId, JSON.stringify(payload), scope.userId];
  const inserted = await c.query(INSERT_SQL, [...row, EVENT_SOURCE, EVENT_TRUST]);
  return inserted.rowCount !== 0;
}

export async function askQuestion(
  deps: QuestionDeps,
  scope: QuestionScope,
  input: Record<string, unknown>,
): Promise<AskOutcome> {
  if (!scopeIsValid(scope)) return refused(QUESTION_NOT_AVAILABLE_TEXT);
  const payload = payloadOf(input, scope, (deps.now ?? Date.now)());
  if (typeof payload === 'string') return refused(payload);
  try {
    return await withUserContext(deps.pool, scope.userId, async (c) => {
      const kind = await threadKind(c, scope);
      if (kind === 'refused') return refused(QUESTION_NOT_AVAILABLE_TEXT);
      await c.query(WRITER_ROLE_SQL);
      await lockTaskEnd(c, scope.taskId);
      if (!(await taskOpen(c, scope, kind))) return refused(QUESTION_NOT_AVAILABLE_TEXT);
      if (await otherQuestionOpen(c, scope)) return refused(QUESTION_OPEN_LIMIT_TEXT);
      if (!(await write(c, scope, payload))) return replay(c, scope);
      const result = { question_id: payload.id, expires_at: payload.expiresAt, duplicate: false };
      return { ok: true, result };
    });
  } catch {
    return refused(QUESTION_FAILED_TEXT);
  }
}
