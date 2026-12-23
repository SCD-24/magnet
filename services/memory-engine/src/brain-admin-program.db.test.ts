import { createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { createPool, withUserContext } from '@magnet/db';
import { BrainMode, GroupKind } from '@magnet/guard-proto';
import { createLogger, peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { createBrainAdminHandlers } from './brain-admin.js';
import { runBrainJob } from './brain/job.js';

const databaseUrl = process.env.DATABASE_URL;
const logger = createLogger('memory-engine-brain-admin-program-test', 'silent');
const platform = {
  values: createContextValues().set(peerSpiffeId, spiffeId('platform-api')),
} as HandlerContext;
const TABLES = ['served', 'lesson_evidence', 'lesson', 'base_rate', 'job_state', 'setting'];
const NOW = new Date('2026-06-01T00:00:00Z');
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const TOOL = 'computer@1:exec';
const EVENT_SQL = `INSERT INTO event_log.event
    (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, 'tool.outcome', $4, $5, $6, 'test', 'system')`;

describe.skipIf(databaseUrl === undefined)('brain lessons with an empty program', () => {
  const pool = createPool(databaseUrl ?? '');
  const h = createBrainAdminHandlers(pool, logger);
  const users: string[] = [];
  const newUser = (): string => {
    users.push(ulid());
    return users.at(-1)!;
  };
  const asWriter = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>) =>
    withUserContext(pool, user, async (c) => {
      await c.query('SET LOCAL ROLE brain_writer');
      return fn(c);
    });
  const list = (userId: string, groupBy: GroupKind) =>
    h.listLessons({ userId, groupBy, includeArchived: false }, platform);

  async function seed(user: string, program: string | null, tasks: string[] = []) {
    const id = ulid();
    await asWriter(user, async (c) => {
      await c.query(
        `INSERT INTO brain.lesson (id, user_id, tool, program, shape_key, error_class, kind, fix,
           state) VALUES ($1, $2, $3, $4, $5, 'exit:1', 'fix', '{"added":["c"]}', 'active')`,
        [id, user, TOOL, program, `${TOOL}\u001f${program ?? ''}\u001f\u001f${id}`],
      );
      for (const task of tasks) {
        await c.query(
          `INSERT INTO brain.lesson_evidence (id, user_id, lesson_id, task_id, event_id, outcome,
             occurred_at) VALUES ($1, $2, $3, $4, $5, 'observed', now())`,
          [ulid(), user, id, task, ulid()],
        );
      }
    });
    return id;
  }

  afterAll(async () => {
    for (const user of users) {
      await asWriter(user, async (c) => {
        for (const t of TABLES) await c.query(`DELETE FROM brain.${t}`);
      });
    }
    await pool.end();
  });

  it('lists a lesson stored with program "" under its tool, never as a nameless group', async () => {
    const user = newUser();
    const empty = await seed(user, '');
    await seed(user, null);
    await seed(user, 'git');
    const listed = await list(user, GroupKind.PROGRAM);
    expect(listed.groups.map((g) => [g.group.kind, g.group.name, g.lessonCount])).toEqual([
      [GroupKind.TOOL, TOOL, 2],
      [GroupKind.PROGRAM, 'git', 1],
    ]);
    const names = [...listed.groups, ...listed.lessons].map((x) => x.group.name);
    expect(names).not.toContain('');
    expect(listed.lessons.find((l) => l.id === empty)?.template).toMatch(/^When computer@1:exec /);
    const one = await h.getLesson({ userId: user, lessonId: empty }, platform);
    expect(one.lesson.group).toEqual({ kind: GroupKind.TOOL, name: TOOL });
  });

  it('counts evidence tasks per lesson in the list as the single-lesson read does', async () => {
    const user = newUser();
    const [t1, t2] = [ulid(), ulid()];
    const many = await seed(user, 'git', [t1, t1, t2]);
    const none = await seed(user, 'git');
    const listed = await list(user, GroupKind.TOOL);
    const counts = new Map(listed.lessons.map((l) => [l.id, l.provenance.taskCount]));
    expect(counts.get(many)).toBe(2);
    expect(counts.get(none)).toBe(0);
    const one = await h.getLesson({ userId: user, lessonId: many }, platform);
    expect(one.lesson.provenance.taskCount).toBe(2);
  });

  it('stores no empty program when the brain job learns from an outcome with program ""', async () => {
    const [user, agent] = [newUser(), ulid()];
    const at = (day: number, hour: number) => NOW.getTime() - day * DAY_MS + hour * HOUR_MS;
    const shape = { tool: 'shell', program: '', names: ['url'] };
    const calls = Array.from({ length: 10 }, (_, i) => ({
      task: ulid(),
      names: ['url'],
      ok: true,
      t: at(10, i),
    }));
    for (const day of [5, 4]) {
      const task = ulid();
      calls.push({ task, names: ['url'], ok: false, t: at(day, 0) });
      calls.push({ task, names: ['c', 'url'], ok: true, t: at(day, 1) });
    }
    await withUserContext(pool, user, async (c) => {
      for (const call of calls) {
        const payload = {
          ...{ taskId: call.task, agentId: agent, callShape: { ...shape, names: call.names } },
          ...{ status: call.ok ? 'ok' : 'error', errorClass: call.ok ? 'ok' : 'exit:128' },
          taint: [],
        };
        await c.query(EVENT_SQL, [ulid(call.t), agent, call.task, payload, new Date(call.t), user]);
      }
    });
    await h.setMode({ userId: user, mode: BrainMode.SHADOW }, platform);
    await runBrainJob(pool, { logger, now: () => NOW });
    const stored = await asWriter(
      user,
      async (c) => (await c.query('SELECT program FROM brain.lesson')).rows,
    );
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.map((r) => r['program'])).not.toContain('');
  });
});
