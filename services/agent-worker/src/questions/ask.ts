/**
 * The agent-side writer of an option question: appends one `question.asked` event for the step's
 * own thread. Nothing registers it as a tool yet (the ask tool, resume on the answer and expiry are
 * #958); it is the one place that may write the event, so that work calls it and cannot skip a check.
 *
 * What the model supplies is only the question, its options, `multiple` and a time to live, and
 * all of it is untrusted text. The user, agent, task and thread of the event come from `scope`
 * (trusted step state), the question id from the Guard request id of the call, the expiry from the
 * clock; none can be set from model input. The payload is validated against
 * `questionAskedPayloadSchema`, the contract the answer route reads it with, before anything is
 * inserted. The insert is `agent_worker_writer`'s, narrowed to trust `untrusted` and source `agent-worker` (0238, 0239).
 */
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
/** How long a question stays open when the model sets no time to live: one day. */
export const QUESTION_TTL_DEFAULT_MINUTES = 1440;
/** Longest time to live the model may ask for: one week. Longer is refused, not clamped. */
export const QUESTION_TTL_MAX_MINUTES = 10_080;

/** Task statuses after which nothing is asked (0095: the task ended). */
const ENDED_STATUSES: readonly string[] = ['done', 'failed', 'cancelled'];

/** Tool error text for a refusal that names the field to fix. */
const invalid = (what: string): string => `invalid: ${what}`;
/** Tool error text when the thread or task is not one this agent may ask in. */
export const QUESTION_NOT_AVAILABLE_TEXT = 'not_available: no question can be asked in this task';
/** Tool error text when the store failed; nothing was written. */
export const QUESTION_FAILED_TEXT =
  'question_failed: the question could not be saved; try again later';

const WRITER_ROLE_SQL = 'SET LOCAL ROLE agent_worker_writer';
const TASK_STATUS_SQL = 'SELECT status FROM runtime.task WHERE id = $1 AND owner_agent_id = $2';
const IS_ROOM_SQL = 'SELECT 1 FROM runtime.room WHERE id = $1 AND user_id = $2';
const INSERT_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, '${EVENT_TYPES.questionAsked}', $4, now(), $5, $6, $7)
  ON CONFLICT DO NOTHING`;

/** The trusted facts of an ask, from step state and the Guard proposal; never from the model. */
export interface QuestionScope {
  userId: string;
  agentId: string;
  taskId: string;
  /** The thread the turn runs in: a chat thread or a room (a room is a thread). */
  threadId: string;
  /** Request id of the Guard proposal: the question id, so a retry or resume asks it once. */
  requestId: string;
}

/** What `askQuestion` needs besides the scope. */
export interface QuestionDeps {
  pool: pg.Pool;
  /** Clock in epoch milliseconds, for the expiry (tests). */
  now?: (() => number) | undefined;
}

/** An ask's result: the question as stored, or a tool error text. */
export type AskOutcome =
  | { ok: true; result: { question_id: string; duplicate: boolean; expires_at?: string } }
  | { ok: false; text: string };

const refused = (text: string): AskOutcome => ({ ok: false, text });

/** The model's input, narrowed: unknown keys are ignored, not copied. */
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

/** The time to live in minutes, or a refusal text. */
function ttlOf(value: unknown): number | string {
  if (value === undefined) return QUESTION_TTL_DEFAULT_MINUTES;
  const ok = typeof value === 'number' && Number.isInteger(value);
  if (ok && value >= 1 && value <= QUESTION_TTL_MAX_MINUTES) return value;
  return invalid(`ttl_minutes must be an integer from 1 to ${QUESTION_TTL_MAX_MINUTES}`);
}

/** Refusal text when two options share an id (the answer would be ambiguous), else undefined. */
function duplicateOptionText(payload: QuestionAskedPayload): string | undefined {
  const ids = payload.options.map((o) => o.id);
  return new Set(ids).size === ids.length ? undefined : invalid('option ids must be unique');
}

/**
 * The payload to store, or a refusal text. Every model-written field passes through the contract
 * schema, so a bound it states (lengths, 1 to {@link QUESTION_MAX_OPTIONS} options) is enforced here
 * and the answer route can parse what is stored.
 */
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

/** Whether the trusted ids are shaped like ids; a malformed one is a bug upstream, so refuse. */
function scopeIsValid(scope: QuestionScope): boolean {
  return [scope.userId, scope.agentId, scope.taskId, scope.threadId, scope.requestId].every((id) =>
    ULID.test(id),
  );
}

/**
 * Whether the agent may ask in this thread: when the thread is a room of the user, the agent must
 * be one of its members and the room unarchived. A chat thread has no table to check against (the
 * task has no thread column and the worker may not read task.created), so for it the thread is the
 * step's own by construction: user, thread and task all come from the same trusted step input, and
 * the event is stored under that user, so no other user can read or answer it.
 */
async function threadAllowed(c: pg.PoolClient, scope: QuestionScope): Promise<boolean> {
  await c.query(ROOMS_ROLE_SQL);
  const room = await c.query(IS_ROOM_SQL, [scope.threadId, scope.userId]);
  if (room.rowCount === 0) return true;
  return roomsQueries.isMember(c, scope.userId, scope.agentId, scope.threadId);
}

/** Whether the task is the user's own (row-level security) and the asking agent's, and has not ended. */
async function taskOpen(c: pg.PoolClient, scope: QuestionScope): Promise<boolean> {
  const params = [scope.taskId, scope.agentId];
  const task = await c.query<{ status: string | null }>(TASK_STATUS_SQL, params);
  const row = task.rows[0];
  return row !== undefined && !ENDED_STATUSES.includes(row.status ?? '');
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

/**
 * Ask the user an option question in the step's thread. Idempotent: the question id is the Guard
 * request id, so a retried activity or an approval resume finds its first question (unique index
 * `question_asked_once_idx`, 0237, with `ON CONFLICT DO NOTHING`) and writes nothing more.
 * Never throws: a database error (after rollback) comes back as a tool error.
 * @param deps - pool and clock.
 * @param scope - the trusted step facts: user, agent, task, thread and request id.
 * @param input - the model's tool input (untrusted): `question`, `options`, `multiple`, `ttl_minutes`.
 * @returns the question id and expiry, or a tool error text.
 */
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
      if (!(await threadAllowed(c, scope))) return refused(QUESTION_NOT_AVAILABLE_TEXT);
      await c.query(WRITER_ROLE_SQL);
      await lockTaskEnd(c, scope.taskId);
      if (!(await taskOpen(c, scope))) return refused(QUESTION_NOT_AVAILABLE_TEXT);
      if (!(await write(c, scope, payload))) {
        // The first ask's expiry stands; this retry's was computed from a later clock.
        return { ok: true, result: { question_id: payload.id, duplicate: true } };
      }
      const result = { question_id: payload.id, expires_at: payload.expiresAt, duplicate: false };
      return { ok: true, result };
    });
  } catch {
    return refused(QUESTION_FAILED_TEXT);
  }
}
