import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { monotonicFactory } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { taskCancelActivities } from './task-cancel-record.js';
import { questionExpiryActivities } from './question-expiry.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

// eventTypes() reads in id order. A plain ulid() is random inside one millisecond, so two events
// written in the same ms (an answer right after its ask) can sort the wrong way round. One
// monotonic factory keeps the ids in the order the events were written.
const ulid = monotonicFactory();

describe.skipIf(!DATABASE_URL)('question expiry against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const threadId = ulid();
  const expiry = questionExpiryActivities({ pool: runtime, newId: ulid });
  const cancel = taskCancelActivities({ pool: runtime, newId: ulid });

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const seedTask = (): Promise<string> => {
    const id = ulid();
    return withUserContext(admin, userId, async (c) => {
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, goal, status, workflow_id, user_id, mode,
           delegation_depth, source_event_id, requested_by, hop)
         VALUES ($1, $2, 'g', 'awaiting_approval', $3, $4, 'normal', 0, $5, 'user', 0)`,
        [id, agentId, `wf-${id}`, userId, ulid()],
      );
      return id;
    });
  };

  const addEvent = (type: string, taskId: string, qid: string, trust: string, source: string) =>
    withUserContext(admin, userId, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`,
        [
          ulid(),
          agentId,
          taskId,
          type,
          JSON.stringify(payloadOf(type, qid, taskId)),
          userId,
          source,
          trust,
        ],
      ),
    );

  const payloadOf = (type: string, id: string, taskId: string): object =>
    type === 'question.asked'
      ? {
          id,
          threadId,
          agentId,
          taskId,
          question: 'Q?',
          options: [{ id: 'a', label: 'A' }],
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }
      : type === 'question.answered'
        ? { id, threadId, agentId, taskId, optionIds: ['a'] }
        : { id, threadId };

  const ask = async (): Promise<{ taskId: string; qid: string }> => {
    const taskId = await seedTask();
    const qid = ulid();
    await addEvent('question.asked', taskId, qid, 'untrusted', 'agent-worker');
    return { taskId, qid };
  };

  const eventTypes = (qid: string) =>
    withUserContext(admin, userId, async (c) => {
      const r = await c.query<{ type: string }>(
        "SELECT type FROM event_log.event WHERE payload->>'id' = $1 ORDER BY id",
        [qid],
      );
      return r.rows.map((row) => row.type);
    });

  it(
    'appends question.expired once, however many times the activity runs',
    async () => {
      const { taskId, qid } = await ask();
      const input = { userId, taskId, questionId: qid };
      expect(await expiry.expireQuestion(input)).toEqual({ outcome: 'expired' });
      expect(await expiry.expireQuestion(input)).toEqual({ outcome: 'expired' });
      expect(await eventTypes(qid)).toEqual(['question.asked', 'question.expired']);
    },
    TIMEOUT_MS,
  );

  it(
    'appends nothing when the question was answered first',
    async () => {
      const { taskId, qid } = await ask();
      await addEvent('question.answered', taskId, qid, 'user', 'platform-api');
      const res = await expiry.expireQuestion({ userId, taskId, questionId: qid });
      expect(res).toEqual({ outcome: 'answered' });
      expect(await eventTypes(qid)).toEqual(['question.asked', 'question.answered']);
    },
    TIMEOUT_MS,
  );

  it(
    "never expires another user's question or one of another task",
    async () => {
      const { qid } = await ask();
      const otherTask = await seedTask();
      await expiry.expireQuestion({ userId, taskId: otherTask, questionId: qid });
      expect(await eventTypes(qid)).toEqual(['question.asked']);
      const stranger = ulid();
      await expiry.expireQuestion({ userId: stranger, taskId: otherTask, questionId: qid });
      expect(await eventTypes(qid)).toEqual(['question.asked']);
    },
    TIMEOUT_MS,
  );

  it(
    'a user cancel closes the open question with the task, and leaves an answered one alone',
    async () => {
      const open = await ask();
      const answered = await ask();
      await addEvent('question.answered', answered.taskId, answered.qid, 'user', 'platform-api');
      const payload = { taskId: open.taskId, agentId, threadId, reason: 'user' as const };
      for (const t of [open, answered]) {
        const taskPayload = { ...payload, taskId: t.taskId };
        const res = await cancel.recordTaskCancelled({
          userId,
          taskId: t.taskId,
          payload: taskPayload,
        });
        expect(res).toEqual({ kind: 'cancelled' });
      }
      expect(await eventTypes(open.qid)).toEqual(['question.asked', 'question.expired']);
      expect(await eventTypes(answered.qid)).toEqual(['question.asked', 'question.answered']);
    },
    TIMEOUT_MS,
  );
});
