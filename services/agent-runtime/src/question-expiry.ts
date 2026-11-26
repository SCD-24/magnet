import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, questionAskedPayloadSchema } from '@magnet/runtime-contracts';
import type { QuestionExpiredPayload } from '@magnet/runtime-contracts';
import type pg from 'pg';

const EVENT_SOURCE = 'agent-runtime';
const EVENT_TRUST = 'system';

/** One question a task asked that has neither an answer nor an expiry event yet. */
interface OpenQuestion {
  agentId: string | null;
  payload: QuestionExpiredPayload;
}

/**
 * The questions a task asked ($1 task) with no question.answered and no question.expired. Read in
 * the caller's tenant context (tenant_isolation), so another user's events never match.
 */
const OPEN_QUESTIONS = `SELECT a.agent_id, a.payload FROM event_log.event a
  WHERE a.task_id = $1 AND a.type = '${EVENT_TYPES.questionAsked}'
    AND NOT EXISTS (
      SELECT 1 FROM event_log.event b
      WHERE b.user_id = a.user_id AND b.payload->>'id' = a.payload->>'id'
        AND b.type IN ('${EVENT_TYPES.questionAnswered}', '${EVENT_TYPES.questionExpired}'))`;

/** Whether a question ($1 id) has an answer. */
const ANSWERED = `SELECT 1 FROM event_log.event
  WHERE type = '${EVENT_TYPES.questionAnswered}' AND payload->>'id' = $1`;

/**
 * Append question.expired. One per question and user (question_expired_once_idx, 0241), so a
 * retry or a second closer inserts nothing more.
 */
const INSERT_EXPIRED = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, '${EVENT_TYPES.questionExpired}', $4, now(), $5, $6, $7)
  ON CONFLICT DO NOTHING`;

async function openQuestions(c: pg.PoolClient, taskId: string): Promise<OpenQuestion[]> {
  const res = await c.query<{ agent_id: string | null; payload: unknown }>(OPEN_QUESTIONS, [
    taskId,
  ]);
  const open: OpenQuestion[] = [];
  for (const row of res.rows) {
    const asked = questionAskedPayloadSchema.safeParse(row.payload);
    if (asked.success) {
      open.push({
        agentId: row.agent_id,
        payload: { id: asked.data.id, threadId: asked.data.threadId },
      });
    }
  }
  return open;
}

async function appendExpired(
  c: pg.PoolClient,
  newId: () => string,
  scope: { userId: string; taskId: string },
  question: OpenQuestion,
): Promise<void> {
  const params = [newId(), question.agentId, scope.taskId, JSON.stringify(question.payload)];
  await c.query(INSERT_EXPIRED, [...params, scope.userId, EVENT_SOURCE, EVENT_TRUST]);
}

/**
 * Close every open question of a task: append question.expired for each that has no answer and no
 * expiry, so cards open in other tabs close. Runs on the caller's client, inside its transaction
 * and tenant context (the cancel record and the failed-status write call it there).
 * @param c - client in a tenant transaction of `userId`.
 * @param newId - event id generator.
 * @param scope - the user and task whose questions close.
 * @returns how many question.expired events were appended.
 */
export async function closeOpenQuestions(
  c: pg.PoolClient,
  newId: () => string,
  scope: { userId: string; taskId: string },
): Promise<number> {
  const open = await openQuestions(c, scope.taskId);
  for (const question of open) await appendExpired(c, newId, scope, question);
  return open.length;
}

/** Input of the expireQuestion activity. */
export interface ExpireQuestionInput {
  userId: string;
  taskId: string;
  questionId: string;
}

/**
 * What expireQuestion did: `expired` (question.expired is recorded, or the question is not there
 * to expire), or `answered` (an answer was recorded first; its signal is on the way).
 */
export type ExpireQuestionResult = { outcome: 'expired' | 'answered' };

/** The question-expiry activity served on the agent-runtime task queue. */
export interface QuestionExpiryActivities {
  /** The wait for an answer ran out: record question.expired unless the question was answered. */
  expireQuestion(input: ExpireQuestionInput): Promise<ExpireQuestionResult>;
}

/**
 * Create the question-expiry activity. It reads the stored question.asked of the task (never the
 * workflow's copy), appends question.expired only when no question.answered exists, in one
 * transaction. An answer that commits in the same instant, after the check, can still land: the
 * workflow resumes with the expired text (the task has moved on) and that user gets 204 from the
 * answer route; the once-indexes keep each of the two events single. Reading `answered` first
 * means the common case, an answer whose signal is on the way, is never turned into an expiry.
 * @param deps - pool and optional event id generator.
 * @param deps.pool - database pool.
 * @param deps.newId - event id generator.
 * @returns the activity implementations.
 */
export function questionExpiryActivities(deps: {
  pool: pg.Pool;
  newId: () => string;
}): QuestionExpiryActivities {
  return {
    expireQuestion: ({ userId, taskId, questionId }) =>
      withUserContext(deps.pool, userId, async (c): Promise<ExpireQuestionResult> => {
        if ((await c.query(ANSWERED, [questionId])).rows.length > 0) return { outcome: 'answered' };
        const open = (await openQuestions(c, taskId)).find((q) => q.payload.id === questionId);
        if (open !== undefined) await appendExpired(c, deps.newId, { userId, taskId }, open);
        return { outcome: 'expired' };
      }),
  };
}
