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

/** `runtime.task.requested_by` of a task the user started by writing in a thread (not a wake, delegation or routine). */
const USER_REQUESTER = 'user';

/** Task statuses after which nothing is asked (0095: the task ended). */
const ENDED_STATUSES: readonly string[] = ['done', 'failed', 'cancelled'];

/** Tool error text for a refusal that names the field to fix. */
const invalid = (what: string): string => `invalid: ${what}`;
/** Tool error text when the thread or task is not one this agent may ask in. */
export const QUESTION_NOT_AVAILABLE_TEXT = 'not_available: no question can be asked in this task';
/**
 * Tool error text for a channel turn (Slack, Teams, email, SMS): the same refusal plus where the
 * question goes instead, so the model does not retry. Only a channel turn has a reply the user reads.
 */
export const QUESTION_CHANNEL_NOT_AVAILABLE_TEXT = `${QUESTION_NOT_AVAILABLE_TEXT}. Ask it in your reply instead.`;
/** Tool error text when the store failed; nothing was written. */
export const QUESTION_FAILED_TEXT =
  'question_failed: the question could not be saved; try again later';
/** Tool error text when the task already has another open question (one open question per task). */
export const QUESTION_OPEN_LIMIT_TEXT =
  'limit_reached: this task already has an open question; wait for the answer';

const WRITER_ROLE_SQL = 'SET LOCAL ROLE agent_worker_writer';
const TASK_STATUS_SQL =
  'SELECT status, requested_by, parent_task_id FROM runtime.task WHERE id = $1 AND owner_agent_id = $2';
const IS_ROOM_SQL = 'SELECT 1 FROM runtime.room WHERE id = $1 AND user_id = $2';
/** Open questions of the task other than this one (0242; SECURITY DEFINER, returns a count). */
const OPEN_COUNT_SQL = 'SELECT event_log.task_open_question_count($1, $2) AS n';
/** Expiry the first ask of a question stored (0242; SECURITY DEFINER, returns one text value). */
const EXPIRES_AT_SQL = 'SELECT event_log.question_expires_at($1) AS expires_at';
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

/**
 * An ask's result: the question as stored, or a tool error text. On a replay (`duplicate: true`)
 * `expires_at` is the FIRST ask's stored expiry, so the caller can suspend with the original one;
 * it is omitted only if the stored question cannot be read back (not expected).
 */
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

/** What kind of thread the step runs in, for an ask: a room the agent is in, a chat thread, or neither. */
type ThreadKind = 'room' | 'chat' | 'refused';

/**
 * The kind of thread the agent may ask in: when the thread is a room of the user, the agent must
 * be one of its members and the room unarchived ('room', else 'refused'). Anything else is a 'chat'
 * thread id, which the step owns by construction (user, thread and task all come from the same
 * trusted step input, and the event is stored under that user, so no other user can read or answer
 * it). Whether the user can see that chat thread is checked against the task in {@link taskOpen}.
 */
async function threadKind(c: pg.PoolClient, scope: QuestionScope): Promise<ThreadKind> {
  await c.query(ROOMS_ROLE_SQL);
  const room = await c.query(IS_ROOM_SQL, [scope.threadId, scope.userId]);
  if (room.rowCount === 0) return 'chat';
  return (await roomsQueries.isMember(c, scope.userId, scope.agentId, scope.threadId))
    ? 'room'
    : 'refused';
}

/**
 * Whether the task is the user's own (row-level security) and the asking agent's, has not ended,
 * and, outside a room, was started by the user in the thread it runs in. A task woken by an agent
 * message or created by a delegation runs under a message id, not a chat thread the user can open,
 * so a question filed there would never be shown (#958, security review L2): it is refused, and the
 * agent gets a tool error instead of a task that waits for an answer nobody can give.
 */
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

/**
 * Whether the task already has another open question (asked, not expired, answered or expired).
 * A retry of an already asked question counts none, so it reaches the insert and is a duplicate.
 */
async function otherQuestionOpen(c: pg.PoolClient, scope: QuestionScope): Promise<boolean> {
  const open = await c.query<{ n: number }>(OPEN_COUNT_SQL, [scope.taskId, scope.requestId]);
  return (open.rows[0]?.n ?? 0) > 0;
}

/** The expiry stored by the first ask of this question, or undefined when it cannot be read. */
async function storedExpiry(c: pg.PoolClient, scope: QuestionScope): Promise<string | undefined> {
  const res = await c.query<{ expires_at: string | null }>(EXPIRES_AT_SQL, [scope.requestId]);
  return res.rows[0]?.expires_at ?? undefined;
}

/**
 * The outcome of a retry whose insert was a no-op: a duplicate. The first ask's expiry stands (this
 * retry's was computed from a later clock), so answer with the stored one; the caller suspends the
 * step with it. If it cannot be read back (not expected) expires_at is omitted.
 */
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

/**
 * Ask the user an option question in the step's thread. Idempotent: the question id is the Guard
 * request id, so a retried activity or an approval resume finds its first question (unique index
 * `question_asked_once_idx`, 0237, with `ON CONFLICT DO NOTHING`) and writes nothing more.
 * At most one open question per task: a new question while another of the task is open is
 * refused ({@link QUESTION_OPEN_LIMIT_TEXT}), so a looping agent cannot flood the thread. The check
 * runs under the task-end advisory lock, so two concurrent asks of one task serialise.
 * Never throws: a database error (after rollback) comes back as a tool error.
 * @param deps - pool and clock.
 * @param scope - the trusted step facts: user, agent, task, thread and request id.
 * @param input - the model's tool input (untrusted): `question`, `options`, `multiple`, `ttl_minutes`.
 * @returns the question id and expiry (on a replay, the first ask's), or a tool error text.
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
