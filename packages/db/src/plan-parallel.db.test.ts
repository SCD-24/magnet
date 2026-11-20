import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, fixture } from './__fixtures__/db.js';
import {
  asOwner,
  callPlan,
  createArgs,
  expectRefused,
  type PlanArgs,
  readPlanTasks,
  seedTask,
  setTaskStatus,
  taskItem,
  planTx,
} from './__fixtures__/plan.js';

const U = fixture('PA');
const AGENT = fixture('PB');
const MAX_TASKS = 40;
const MAX_FILES = 100;
const OVERLAP = 'plan_files_overlap';

/** Whether `runtime.plan_paths_overlap(a, b)` is true, called as the plan store's owner. */
async function overlap(c: pg.Client, a: string[], b: string[]): Promise<boolean> {
  const sql = 'SELECT runtime.plan_paths_overlap($1::jsonb, $2::jsonb) AS r';
  const rows = await asOwner<{ r: boolean }>(c, U, sql, [JSON.stringify(a), JSON.stringify(b)]);
  return rows[0]!.r;
}

/** Creates a plan with `tasks` from a fresh task of AGENT. */
async function create(c: pg.Client, tasks: PlanArgs[]): Promise<{ task: string; id: string }> {
  const task = await seedTask(c, U, AGENT);
  const res = await callPlan(c, U, 'create', task, createArgs({ tasks }));
  return { task, id: res.plan.id };
}

/** Expects a create with `tasks` to be refused with 'plan_files_overlap'. */
async function createRefused(c: pg.Client, tasks: PlanArgs[]): Promise<void> {
  const task = await seedTask(c, U, AGENT);
  await expectRefused(c, U, { fn: 'create', taskId: task, args: createArgs({ tasks }) }, OVERLAP);
}

describe.skipIf(!dbUrl)('plan rules for parallel work: disjoint files (0191, integration)', () => {
  it('compares paths after normalising them', async () => {
    await planTx(async (c) => {
      const clash: [string[], string[]][] = [
        [['src/a.ts'], ['src/a.ts']],
        [['./a'], ['a']],
        [['a//b'], ['a/b']],
        [['a/./b'], ['a/b']],
        [['src/'], ['src/lib/a.ts']],
        [['src//'], ['src/a.ts']],
        [['src/a.ts'], ['x', 'src/']],
      ];
      for (const [a, b] of clash) expect(await overlap(c, a, b), `${a} ${b}`).toBe(true);
      const apart: [string[], string[]][] = [
        [[], ['a']],
        [['a'], []],
        [
          ['a', 'b'],
          ['c', 'd'],
        ],
        [['src'], ['src/a.ts']],
        [['src/'], ['srcx/a.ts']],
        [['a.b'], ['a/b']],
      ];
      for (const [a, b] of apart) expect(await overlap(c, a, b), `${a} ${b}`).toBe(false);
    });
  });

  it('lets a path with a `..` segment, `.` and `./` clash with every path', async () => {
    await planTx(async (c) => {
      for (const wild of ['a/../b', '.', './', '..']) {
        expect(await overlap(c, [wild], ['docs/unrelated.md']), wild).toBe(true);
        expect(await overlap(c, ['docs/unrelated.md'], [wild]), wild).toBe(true);
        expect(await overlap(c, [wild], []), wild).toBe(false);
      }
    });
  });

  it('refuses a create whose wave-1 tasks share a file, also through shared_files', async () => {
    await planTx(async (c) => {
      const a = taskItem('t1', { files: ['src/a.ts'] });
      await createRefused(c, [a, taskItem('t2', { files: ['./src//a.ts'] })]);
      const shared = { files: ['src/b.ts'], shared_files: ['src/a.ts'] };
      await createRefused(c, [a, taskItem('t2', shared)]);
      await createRefused(c, [a, taskItem('t2', { files: ['src/'] })]);
      const plan = await create(c, [a, taskItem('t2', { wave: 2, files: ['src/a.ts'] })]);
      expect((await readPlanTasks(c, U, plan.id)).map((row) => row['wave'])).toEqual([1, 2]);
    });
  });

  it('refuses an update that moves a task into a clashing wave or changes its files', async () => {
    await planTx(async (c) => {
      const plan = await create(c, [
        taskItem('t1', { files: ['src/a.ts'] }),
        taskItem('t2', { wave: 2, files: ['src/a.ts'] }),
        taskItem('t3', { files: ['src/c.ts'] }),
      ]);
      const update = (args: PlanArgs) => ({
        fn: 'update' as const,
        taskId: plan.task,
        args: { plan: plan.id, ...args },
      });
      await expectRefused(c, U, update({ change_tasks: [{ id: 't2', wave: 1 }] }), OVERLAP);
      const files = { change_tasks: [{ id: 't3', files: ['src/c.ts', 'src/a.ts'] }] };
      await expectRefused(c, U, update(files), OVERLAP);
      const shared = { change_tasks: [{ id: 't3', shared_files: ['./src/a.ts'] }] };
      await expectRefused(c, U, update(shared), OVERLAP);
      const rows = await readPlanTasks(c, U, plan.id);
      expect(rows.map((row) => [row['id'], row['wave'], row['files']])).toEqual([
        ['t1', 1, ['src/a.ts']],
        ['t2', 2, ['src/a.ts']],
        ['t3', 1, ['src/c.ts']],
      ]);
    });
  });

  it('accepts a task added to a wave whose clashing task is done, then refuses to reopen it', async () => {
    await planTx(async (c) => {
      const plan = await create(c, [taskItem('t1', { files: ['src/a.ts'] })]);
      const add = { plan: plan.id, add_tasks: [taskItem('fix', { files: ['src/a.ts'] })] };
      await expectRefused(c, U, { fn: 'update', taskId: plan.task, args: add }, OVERLAP);
      await setTaskStatus(c, U, plan.id, 't1', 'done');
      await callPlan(c, U, 'update', plan.task, add);
      const reopen = { plan: plan.id, reopen_tasks: ['t1'] };
      await expectRefused(c, U, { fn: 'update', taskId: plan.task, args: reopen }, OVERLAP);
      const rows = await readPlanTasks(c, U, plan.id);
      expect(rows.map((row) => [row['id'], row['status']])).toEqual([
        ['t1', 'done'],
        ['fix', 'open'],
      ]);
    });
  });

  it('reopens a done task whose files clash with no task of its wave', async () => {
    await planTx(async (c) => {
      const plan = await create(c, [
        taskItem('t1', { files: ['src/a.ts'] }),
        taskItem('t2', { files: ['src/b.ts'] }),
        taskItem('t3', { wave: 2, files: ['src/a.ts'] }),
      ]);
      await setTaskStatus(c, U, plan.id, 't1', 'done');
      await callPlan(c, U, 'update', plan.task, { plan: plan.id, reopen_tasks: ['t1'] });
      const rows = await readPlanTasks(c, U, plan.id);
      expect(rows.map((row) => [row['id'], row['status']])).toEqual([
        ['t1', 'open'],
        ['t2', 'open'],
        ['t3', 'open'],
      ]);
    });
  });

  it('checks 40 tasks of 100 files each in one wave', async () => {
    await planTx(async (c) => {
      const tasks = Array.from({ length: MAX_TASKS }, (_, i) =>
        taskItem(`t${i}`, {
          files: Array.from({ length: MAX_FILES }, (__, j) => `src/t${i}/f${j}.ts`),
        }),
      );
      const last = tasks[MAX_TASKS - 1]!;
      await createRefused(c, [...tasks.slice(0, -1), { ...last, shared_files: ['src/t0/'] }]);
      const plan = await create(c, tasks);
      expect(await readPlanTasks(c, U, plan.id)).toHaveLength(MAX_TASKS);
    });
  });
});
