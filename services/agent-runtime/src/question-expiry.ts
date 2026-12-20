import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, questionAskedPayloadSchema } from '@magnet/runtime-contracts';
import type { QuestionExpiredPayload } from '@magnet/runtime-contracts';
import type pg from 'pg';

const EVENT_SOURCE = 'agent-runtime';
const EVENT_TRUST = 'system';

interface OpenQuestion {
  agentId: string | null;
  payload: QuestionExpiredPayload;
}

const OPEN_QUESTIONS = `SELECT a.agent_id, a.payload FROM event_log.event a
  WHERE a.task_id = $1 AND a.type = '${EVENT_TYPES.questionAsked}'
    AND NOT EXISTS (
      SELECT 1 FROM event_log.event b
      WHERE b.user_id = a.user_id AND b.payload->>'id' = a.payload->>'id'
        AND b.type IN ('${EVENT_TYPES.questionAnswered}', '${EVENT_TYPES.questionExpired}'))`;

const ANSWERED = `SELECT 1 FROM event_log.event
  WHERE type = '${EVENT_TYPES.questionAnswered}' AND payload->>'id' = $1`;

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

export async function closeOpenQuestions(
  c: pg.PoolClient,
  newId: () => string,
  scope: { userId: string; taskId: string },
): Promise<number> {
  const open = await openQuestions(c, scope.taskId);
  for (const question of open) await appendExpired(c, newId, scope, question);
  return open.length;
}

export interface ExpireQuestionInput {
  userId: string;
  taskId: string;
  questionId: string;
}

export type ExpireQuestionResult = { outcome: 'expired' | 'answered' };

export interface QuestionExpiryActivities {
  expireQuestion(input: ExpireQuestionInput): Promise<ExpireQuestionResult>;
}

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
