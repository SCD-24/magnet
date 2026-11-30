import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readCancelledContext } from './cancelled-context.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
/** Monotonic, so the tasks seeded in order sort in that order by id. */
const ulid = monotonicFactory();

describe.skipIf(!DATABASE_URL)('readCancelledContext against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  let threadId = ulid();

  /** The user and agent exist, so thread_state rows naming the agent pass row-level security. */
  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `cc-${userId}`,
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

  /** `at` shifts occurred_at from now(), e.g. '-2 seconds'. */
  const event = (
    c: pg.PoolClient,
    e: { id?: string; task?: string; type: string; body: object; at?: string },
  ) =>
    c.query(
      `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
       VALUES ($1, NULL, $2, $3, $4, now() + $7::interval, $5, 'test', $6)`,
      [e.id ?? ulid(), e.task ?? null, e.type, JSON.stringify(e.body), userId, 'user', e.at ?? '0'],
    );

  /** A user task with its message.received and task.created events, as routing writes them. */
  const seedTask = (status: string, text: string, side?: boolean, at?: string): Promise<string> => {
    const id = ulid();
    const messageId = ulid();
    return withUserContext(admin, userId, async (c) => {
      await event(c, { id: messageId, type: 'message.received', body: { threadId, text }, at });
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, goal, status, workflow_id, user_id, mode,
           delegation_depth, source_event_id, requested_by, hop)
         VALUES ($1, $2, 'g', $3, $4, $5, 'normal', 0, $6, 'user', 0)`,
        [id, agentId, status, `wf-${id}`, userId, messageId],
      );
      await event(c, { task: id, type: 'task.created', body: { taskId: id, threadId, side } });
      return id;
    });
  };

  const record = (task: string, type: string, body: object) =>
    withUserContext(admin, userId, (c) => event(c, { task, type, body }));

  it(
    "reads the cancelled tasks' messages and what the stopped task had completed",
    async () => {
      await seedTask('done', 'earlier');
      const stopped = await seedTask('cancelled', 'running one');
      await record(stopped, 'task.cancelled', { reason: 'user' });
      await record(stopped, 'tool.outcome', { toolRef: 'files@1:write', status: 'ok' });
      await record(stopped, 'tool.outcome', { toolRef: 'files@1:read', status: 'error' });
      await seedTask('cancelled', 'queued two');
      const taskId = await seedTask('queued', 'now');
      const out = await readCancelledContext(runtime, { userId, agentId, threadId, taskId });
      expect(out.messages.map((m) => [m.role, m.text])).toEqual([
        ['user', 'running one'],
        ['user', 'queued two'],
      ]);
      expect(out.note?.text).toBe(
        'The user stopped your previous work here; 1 action had completed: files@1:write.' +
          ' Do not continue or redo the stopped work unless the user asks for it again.',
      );
    },
    TIMEOUT_MS,
  );

  const messagesOf = async (): Promise<string[]> => {
    const taskId = await seedTask('queued', 'now');
    const out = await readCancelledContext(runtime, { userId, agentId, threadId, taskId });
    return out.messages.map((m) => m.text);
  };
  /** A thread of its own, so the cases do not see each other's tasks. */
  const isolate = (): void => {
    threadId = ulid();
  };

  it(
    'includes failed tasks, skips recorded ones and keeps failed usage unrecorded',
    async () => {
      isolate();
      await seedTask('failed', 'failed plain');
      const replied = await seedTask('failed', 'failed replied');
      await record(replied, 'agent.reply', {});
      const silent = await seedTask('failed', 'failed silent');
      await record(silent, 'step.model_call', { silent: true });
      const usage = await seedTask('failed', 'failed usage');
      await record(usage, 'step.model_call', {});
      await seedTask('cancelled', 'cancelled one');
      expect(await messagesOf()).toEqual(['failed plain', 'failed usage', 'cancelled one']);
    },
    TIMEOUT_MS,
  );

  it(
    'leaves out side questions, and their stop note',
    async () => {
      isolate();
      await seedTask('cancelled', 'kept');
      const side = await seedTask('cancelled', 'aside', true);
      await record(side, 'task.cancelled', { reason: 'user' });
      await seedTask('failed', 'failed aside', true);
      const taskId = await seedTask('queued', 'now');
      const out = await readCancelledContext(runtime, { userId, agentId, threadId, taskId });
      expect(out.messages.map((m) => m.text)).toEqual(['kept']);
      expect(out.note).toBeUndefined();
    },
    TIMEOUT_MS,
  );

  it(
    'collapses identical text to the newest and leaves no stop note for a failed task',
    async () => {
      isolate();
      await seedTask('cancelled', 'same');
      await seedTask('failed', 'other');
      await seedTask('failed', 'same');
      const taskId = await seedTask('queued', 'now');
      const out = await readCancelledContext(runtime, { userId, agentId, threadId, taskId });
      expect(out.messages.map((m) => m.text)).toEqual(['other', 'same']);
      expect(out.note).toBeUndefined();
    },
    TIMEOUT_MS,
  );

  /** Write the thread's state row; `untilAgo` / `cutoffAgo` are intervals before now(). */
  const setState = (
    thread: string,
    fields: { untilAgo?: string; parent?: string; cutoffAgo?: string },
  ) =>
    withUserContext(admin, userId, (c) =>
      c.query(
        `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id, summary, summary_until,
           parent_thread_id, parent_cutoff_at)
         VALUES ($1, $2, $3, CASE WHEN $4::interval IS NULL THEN NULL ELSE 'summary' END,
           date_trunc('milliseconds', now() - $4::interval), $5,
           date_trunc('milliseconds', now() - $6::interval))`,
        [
          thread,
          userId,
          agentId,
          fields.untilAgo ?? null,
          fields.parent ?? null,
          fields.cutoffAgo ?? null,
        ],
      ),
    );

  it(
    'keeps messages sent before a thread summary apart: the summary does not cover them',
    async () => {
      isolate();
      await seedTask('cancelled', 'before summary', false, '-2 seconds');
      await seedTask('failed', 'kept');
      await setState(threadId, { untilAgo: '1 second' });
      const taskId = await seedTask('queued', 'now');
      const out = await readCancelledContext(runtime, { userId, agentId, threadId, taskId });
      expect(out.messages.map((m) => m.text)).toEqual(['kept']);
      expect(out.beforeSummary?.map((m) => m.text)).toEqual(['before summary']);
    },
    TIMEOUT_MS,
  );

  it(
    "includes a fork parent's messages up to the cutoff only",
    async () => {
      isolate();
      const parent = threadId;
      await seedTask('cancelled', 'before fork', false, '-2 seconds');
      await seedTask('cancelled', 'after fork');
      isolate();
      await setState(threadId, { parent, cutoffAgo: '1 second' });
      await seedTask('failed', 'in fork');
      expect(await messagesOf()).toEqual(['before fork', 'in fork']);
    },
    TIMEOUT_MS,
  );
});
