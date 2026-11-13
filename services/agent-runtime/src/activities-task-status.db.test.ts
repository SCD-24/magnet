import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { createRuntimeActivities } from './activities.js';
import { agents, memory, tools } from './activities-fixtures.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const TERMINAL = ['done', 'failed', 'cancelled'];
const UNFINISHED = [
  'queued',
  'running',
  'awaiting_approval',
  'awaiting_control',
  'awaiting_delegations',
];

describe.skipIf(!DATABASE_URL)('setTaskStatus against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const acts = createRuntimeActivities({ pool: runtime, memory, agents, tools });

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `taskstatus-${userId}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agentId,
        userId,
      ]);
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  /** A task of the agent as the runtime writes one, already in `status`. */
  const taskIn = async (status: string | null): Promise<string> => {
    const id = ulid();
    await withUserContext(runtime, userId, (c) =>
      c.query(
        `INSERT INTO runtime.task
           (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
            source_event_id, requested_by, hop, correlation_id)
         VALUES ($1, $2, 'Respond to a message', $3, $4, $5, 'normal', 0, $6, 'user', 0, NULL)`,
        [id, agentId, status, `task-${id}`, userId, ulid()],
      ),
    );
    return id;
  };

  const statusOf = (taskId: string): Promise<string | null | undefined> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query<{ status: string | null }>(
        'SELECT status FROM runtime.task WHERE id = $1',
        [taskId],
      );
      return r.rows[0]?.status;
    });

  /** The status of a task in `from` after the activity wrote `to`. */
  const after = async (from: string | null, to: string): Promise<string | null | undefined> => {
    const taskId = await taskIn(from);
    await acts.setTaskStatus({ userId, taskId, status: to });
    return statusOf(taskId);
  };

  it(
    'leaves a finished task as it is when an unfinished status is written',
    async () => {
      for (const from of TERMINAL) {
        for (const to of UNFINISHED) expect(await after(from, to), `${from} -> ${to}`).toBe(from);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'finishes an unfinished task and moves it between unfinished statuses',
    async () => {
      for (const from of UNFINISHED) {
        for (const to of [...TERMINAL, ...UNFINISHED]) {
          expect(await after(from, to), `${from} -> ${to}`).toBe(to);
        }
      }
      expect(await after(null, 'running')).toBe('running');
    },
    TIMEOUT_MS,
  );

  const cancelledEvents = (taskId: string): Promise<number> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query(
        "SELECT 1 FROM event_log.event WHERE task_id = $1 AND type = 'task.cancelled'",
        [taskId],
      );
      return r.rows.length;
    });

  /** Record a user cancel on a task in `from`; its status and task.cancelled count after. */
  const cancelIn = async (from: string) => {
    const taskId = await taskIn(from);
    const payload = { taskId, agentId, reason: 'user' as const };
    const recorded = await acts.recordTaskCancelled({ userId, taskId, payload });
    return { recorded, status: await statusOf(taskId), events: await cancelledEvents(taskId) };
  };

  it(
    'records a cancel only on an unfinished task, with exactly one task.cancelled',
    async () => {
      for (const from of TERMINAL) {
        expect(await cancelIn(from), from).toEqual({
          recorded: { kind: 'finished' },
          status: from,
          events: 0,
        });
      }
      for (const from of UNFINISHED) {
        expect(await cancelIn(from), from).toEqual({
          recorded: { kind: 'cancelled' },
          status: 'cancelled',
          events: 1,
        });
      }
    },
    TIMEOUT_MS,
  );

  /** A worker event of the task's step, as its final write commits it. */
  const stepEvent = async (taskId: string, type: string, payload: object) => {
    const id = ulid();
    await withUserContext(admin, userId, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id,
           source, trust) VALUES ($1, $2, $3, $4, $5, now(), $6, 'agent-worker', 'untrusted')`,
        [id, agentId, taskId, type, JSON.stringify(payload), userId],
      ),
    );
    return { id };
  };

  it(
    'leaves a running task whose step already committed its end (reply or silent) to finish',
    async () => {
      for (const [type, payload, kind] of [
        ['agent.reply', { text: 'hi' }, 'replied'],
        ['step.model_call', { silent: true }, 'silent'],
      ] as const) {
        const taskId = await taskIn('running');
        await stepEvent(taskId, type, payload);
        const payloadOut = { taskId, agentId, reason: 'user' as const };
        const recorded = await acts.recordTaskCancelled({ userId, taskId, payload: payloadOut });
        expect(recorded.kind).toBe(kind);
        expect(await statusOf(taskId)).toBe('running');
        expect(await cancelledEvents(taskId)).toBe(0);
      }
    },
    TIMEOUT_MS,
  );

  /** Record a user cancel on a running task; its outcome, status and task.cancelled count after. */
  const cancelRunning = async (taskId: string) => {
    const payload = { taskId, agentId, reason: 'user' as const };
    const recorded = await acts.recordTaskCancelled({ userId, taskId, payload });
    return { recorded, status: await statusOf(taskId), events: await cancelledEvents(taskId) };
  };

  it(
    'cancels a task that only posted to a room; one that also replied finishes with that reply',
    async () => {
      const roomPost = { text: 'posted to a room', via: 'room_post' };
      const posted = await taskIn('running');
      await stepEvent(posted, 'agent.reply', roomPost);
      expect(await cancelRunning(posted)).toEqual({
        recorded: { kind: 'cancelled' },
        status: 'cancelled',
        events: 1,
      });
      const replied = await taskIn('running');
      await stepEvent(replied, 'agent.reply', roomPost);
      const replyId = (await stepEvent(replied, 'agent.reply', { text: 'the answer' })).id;
      expect(await cancelRunning(replied)).toEqual({
        recorded: { kind: 'replied', replyEventId: replyId },
        status: 'running',
        events: 0,
      });
    },
    TIMEOUT_MS,
  );

  it(
    'moves a finished task to another final status',
    async () => {
      for (const from of TERMINAL) {
        for (const to of TERMINAL) expect(await after(from, to), `${from} -> ${to}`).toBe(to);
      }
    },
    TIMEOUT_MS,
  );
});
