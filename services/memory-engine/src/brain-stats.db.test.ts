/**
 * BrainAdmin Stats totals and health comparison over real Postgres RLS. Needs a migrated Postgres
 * (`DATABASE_URL`, a non-superuser login that can SET ROLE brain_writer and memory_engine_reader);
 * the suite is skipped cleanly without it.
 */
import { createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { createPool, withUserContext } from '@magnet/db';
import { createLogger, peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { taskFeedbackPayloadSchema } from '../../../packages/runtime-contracts/src/task-feedback.js';
import { toolOutcomePayloadSchema } from '../../../packages/runtime-contracts/src/tool-outcome.js';
import { createBrainAdminHandlers } from './brain-admin.js';
import { unique } from './context-harness.js';
import { keyAt } from './brain/keys.js';
import type { CallShape } from './brain/keys.js';

const databaseUrl = process.env.DATABASE_URL;
const logger = createLogger('memory-engine-brain-stats-test', 'silent');
const platform = {
  values: createContextValues().set(peerSpiffeId, spiffeId('platform-api')),
} as HandlerContext;
const TABLES = ['served', 'lesson_evidence', 'lesson', 'base_rate'];
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DURATION_MS = 1500;
const SHAPE: CallShape = { tool: 'shell', program: 'git', names: ['url'] };
const EVENT_SQL = `INSERT INTO event_log.event
    (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, $6, $7, 'test', 'system')`;
const SERVED_SQL = `INSERT INTO brain.served (id, user_id, agent_id, task_id, lesson_id, stage, mode,
    followed, worked, withheld) VALUES ($1, $2, $3, $4, $5, 'before_call', $6, $7, $8, $9)`;

interface Serve {
  task: string;
  lesson: string;
  mode?: 'on' | 'shadow';
  followed?: boolean;
  worked?: boolean;
  withheld?: boolean;
}

describe.skipIf(databaseUrl === undefined)('BrainAdmin stats (requires DATABASE_URL)', () => {
  const pool = createPool(databaseUrl ?? '');
  const h = createBrainAdminHandlers(pool, logger);
  const users: string[] = [];
  const newUser = (): string => {
    users.push(unique());
    return users.at(-1)!;
  };
  const asWriter = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>) =>
    withUserContext(pool, user, async (c) => {
      await c.query('SET LOCAL ROLE brain_writer');
      return fn(c);
    });
  const minutesAgo = (m: number): Date => new Date(Date.now() - m * MINUTE_MS);

  async function seedLesson(user: string, withDuration: boolean): Promise<string> {
    const [id, key] = [unique(), keyAt({ ...SHAPE, names: [unique()] }, 'shape')];
    await asWriter(user, async (c) => {
      await c.query(
        `INSERT INTO brain.lesson (id, user_id, tool, program, shape_key, error_class, kind, fix)
         VALUES ($1, $2, 'shell', 'git', $3, 'exit:1', 'fix', '{}')`,
        [id, user, key],
      );
      if (!withDuration) return;
      await c.query(
        `INSERT INTO brain.base_rate (user_id, key_level, key, window_start, duration_ms_p50)
         VALUES ($1, 'shape', $2, now(), $3)`,
        [user, key, DURATION_MS],
      );
    });
    return id;
  }

  const serve = (user: string, s: Serve) =>
    asWriter(user, (c) => {
      const flags = [s.followed ?? true, s.worked ?? true, s.withheld ?? false];
      return c.query(SERVED_SQL, [
        unique(),
        user,
        unique(),
        s.task,
        s.lesson,
        s.mode ?? 'on',
        ...flags,
      ]);
    });

  const event = (
    user: string,
    e: { type: string; task?: string; agent: string; payload: unknown; at: Date },
  ) =>
    withUserContext(pool, user, (c) =>
      c.query(EVENT_SQL, [unique(), e.agent, e.task ?? null, e.type, e.payload, e.at, user]),
    );

  const outcome = (
    user: string,
    task: string,
    agent = unique(),
    at = minutesAgo(HOUR_MS / MINUTE_MS),
    ended: { status: string; errorClass: string } = { status: 'ok', errorClass: 'ok' },
  ) =>
    event(user, {
      ...{ type: 'tool.outcome', task, agent, at },
      payload: toolOutcomePayloadSchema.parse({
        ...{ taskId: task, agentId: agent, toolRef: 'shell', action: 'run', requestId: unique() },
        ...{ callShape: SHAPE, ...ended, taint: [] },
      }),
    });

  afterAll(async () => {
    for (const user of users) {
      await asWriter(user, async (c) => {
        for (const t of TABLES) await c.query(`DELETE FROM brain.${t}`);
      });
    }
    await pool.end();
  });

  it('omits the totals and the health comparison when there is no data', async () => {
    const res = await h.stats({ userId: newUser() }, platform);
    expect(res.failuresAvoided).toBeUndefined();
    expect(res.timeSavedMs).toBeUndefined();
    expect(res.lessonTasks).toBeUndefined();
    expect(res.health).toBeUndefined();
  });

  it('reports the job switch and interval only when the interval is given', async () => {
    const user = newUser();
    const unset = await h.stats({ userId: user }, platform);
    expect(unset.jobEnabled).toBeUndefined();
    expect(unset.jobIntervalMs).toBeUndefined();
    const off = await createBrainAdminHandlers(pool, logger, { jobIntervalMs: 0 }).stats(
      { userId: user },
      platform,
    );
    expect([off.jobEnabled, off.jobIntervalMs]).toEqual([false, 0n]);
    const on = await createBrainAdminHandlers(pool, logger, { jobIntervalMs: HOUR_MS }).stats(
      { userId: user },
      platform,
    );
    expect([on.jobEnabled, on.jobIntervalMs]).toEqual([true, BigInt(HOUR_MS)]);
  });

  it('counts failures avoided, time saved, lesson tasks and bad tasks with and without a lesson', async () => {
    const user = newUser();
    const [timed, untimed] = [await seedLesson(user, true), await seedLesson(user, false)];
    const t = Object.fromEntries(
      ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9'].map((k) => [k, unique()]),
    ) as Record<string, string>;
    await serve(user, { task: t.t1!, lesson: timed });
    await serve(user, { task: t.t2!, lesson: timed });
    await serve(user, { task: t.t3!, lesson: timed, worked: false });
    await serve(user, { task: t.t4!, lesson: untimed });
    await serve(user, { task: t.t5!, lesson: timed, withheld: true });
    await serve(user, { task: t.t6!, lesson: timed, mode: 'shadow' });
    const takeoverAgent = unique();
    for (const task of Object.values(t)) {
      await outcome(user, task, task === t.t7 ? takeoverAgent : unique());
    }
    const failed = { taskId: t.t2! };
    const feedback = taskFeedbackPayloadSchema.parse({
      ...{ taskId: t.t4!, threadId: unique(), agentId: unique(), verdict: 'down' },
    });
    const denial = {
      ...{ approval_id: unique(), approved: false, decided_by: user, request_id: unique() },
      ...{ action_hash: 'ab'.repeat(32), risk_class: 'write_reversible' },
    };
    const control = { agent_id: takeoverAgent, from: 'agent', to: 'user' };
    const at = minutesAgo(1);
    const taken = new Date(minutesAgo(HOUR_MS / MINUTE_MS).getTime() + MINUTE_MS);
    await event(user, { type: 'task.failed', task: t.t2, agent: unique(), payload: failed, at });
    await event(user, {
      type: 'task.feedback',
      task: t.t4,
      agent: unique(),
      payload: feedback,
      at,
    });
    await event(user, {
      type: 'approval.decided',
      task: t.t5,
      agent: unique(),
      payload: denial,
      at,
    });
    await event(user, {
      type: 'computer.control_changed',
      agent: takeoverAgent,
      payload: control,
      at: taken,
    });

    const res = await h.stats({ userId: user }, platform);
    expect(res.failuresAvoided).toBe(3n);
    expect(res.timeSavedMs).toBe(BigInt(2 * DURATION_MS));
    expect(res.lessonTasks).toBe(4n);
    expect(res.health).toEqual({
      ...{ withLessonTasks: 4n, withLessonBad: 2n },
      ...{ withoutLessonTasks: 5n, withoutLessonBad: 2n },
    });
  });

  it('reports lesson totals without health when no task has an event', async () => {
    const user = newUser();
    await serve(user, { task: unique(), lesson: await seedLesson(user, false) });
    const res = await h.stats({ userId: user }, platform);
    expect(res).toMatchObject({ failuresAvoided: 1n, timeSavedMs: 0n, lessonTasks: 1n });
    expect(res.health).toBeUndefined();
  });

  it('leaves out of the health comparison a task whose only call never ran', async () => {
    const user = newUser();
    await serve(user, { task: unique(), lesson: await seedLesson(user, false) });
    const denied = { status: 'denied', errorClass: 'not_run:approval_denied' };
    await outcome(user, unique(), unique(), undefined, denied);
    const res = await h.stats({ userId: user }, platform);
    expect(res.health).toBeUndefined();
  });
});
