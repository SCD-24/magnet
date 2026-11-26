import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { questionActivities } from './question-answer.js';
import { handleQuestionAnswered } from './question-answered-subscriber.js';
import type { RoutingDeps } from './routing.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

describe.skipIf(!DATABASE_URL)('question.answered handling against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const threadId = ulid();

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const seedTask = (owner: string, status: string): Promise<string> => {
    const id = ulid();
    return withUserContext(admin, owner, async (c) => {
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, goal, status, workflow_id, user_id, mode,
           delegation_depth, source_event_id, requested_by, hop)
         VALUES ($1, $2, 'g', $3, $4, $5, 'normal', 0, $6, 'user', 0)`,
        [id, agentId, status, `wf-`, owner, ulid()],
      );
      return id;
    });
  };

  const seedAsked = (owner: string, questionId: string, taskId: string): Promise<unknown> =>
    withUserContext(admin, owner, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, $2, $3, 'question.asked', $4, now(), $5, 'agent-worker', 'untrusted')`,
        [
          ulid(),
          agentId,
          taskId,
          JSON.stringify({
            id: questionId,
            threadId,
            agentId,
            taskId,
            question: 'Deploy?',
            options: [
              { id: 'now', label: 'Deploy now' },
              { id: 'later', label: 'Tomorrow' },
            ],
            expiresAt: '2099-01-01T00:00:00Z',
          }),
          owner,
        ],
      ),
    );

  const depsWith = (signal: () => Promise<void>): RoutingDeps =>
    ({
      pool: runtime,
      logger: createLogger('test', 'silent'),
      temporal: { workflow: { start: vi.fn(), getHandle: () => ({ signal }) } },
      newId: ulid,
    }) as unknown as RoutingDeps;

  const answered = (owner: string, questionId: string, taskId: string, agent = agentId) => ({
    id: ulid(),
    user_id: owner,
    payload: { id: questionId, threadId, agentId: agent, taskId, optionIds: ['later'] },
  });

  it(
    "signals the user's own unfinished task, never a finished, foreign or other agent's task",
    async () => {
      const waiting = await seedTask(userId, 'awaiting_approval');
      const done = await seedTask(userId, 'done');
      const otherUser = ulid();
      const foreign = await seedTask(otherUser, 'awaiting_approval');
      const signal = vi.fn<() => Promise<void>>(() => Promise.resolve());
      const deps = depsWith(signal);
      await handleQuestionAnswered(deps, answered(userId, ulid(), waiting));
      expect(signal).toHaveBeenCalledTimes(1);
      await handleQuestionAnswered(deps, answered(userId, ulid(), done));
      await handleQuestionAnswered(deps, answered(userId, ulid(), foreign));
      await handleQuestionAnswered(deps, answered(userId, ulid(), waiting, ulid()));
      expect(signal).toHaveBeenCalledTimes(1);
    },
    TIMEOUT_MS,
  );

  it(
    'turns an answer into the stored option label, for the question of that user only',
    async () => {
      const task = await seedTask(userId, 'awaiting_approval');
      const questionId = ulid();
      await seedAsked(userId, questionId, task);
      const acts = questionActivities({ pool: runtime });
      const input = { userId, questionId, optionIds: ['later'] };
      expect((await acts.describeQuestionAnswer(input)).content).toContain('- Tomorrow');
      const other = await acts.describeQuestionAnswer({ ...input, userId: ulid() });
      expect(other.isError).toBe(true);
    },
    TIMEOUT_MS,
  );
});
