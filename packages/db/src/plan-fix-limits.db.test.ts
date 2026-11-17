import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, fixture } from './__fixtures__/db.js';
import {
  asOwner,
  callPlan,
  createArgs,
  expectRefused,
  type PlanArgs,
  type PlanSummary,
  seedTask,
  planTx,
} from './__fixtures__/plan.js';

const U = fixture('NA');
const AGENT = fixture('NB');
const OTHER_AGENT = fixture('NC');
/** PLAN_MAX_OPEN_PLANS of the plan contract. */
const MAX_OPEN_PLANS = 20;
/** PLAN_MAX_REPO_MAPS of the plan contract. */
const MAX_REPO_MAPS = 50;
const COUNTS_SQL = `SELECT (SELECT count(*)::int FROM runtime.plan WHERE agent_id = $1) AS plans,
    (SELECT count(*)::int FROM runtime.plan_link) AS links,
    (SELECT count(*)::int FROM runtime.repo_map WHERE agent_id = $1) AS maps`;

type Created = { plan: PlanSummary; created: boolean };

const key = (i: number): string => `git.example.org/team/app-${i}`;
const args = (i: number): PlanArgs => createArgs({ repo_key: key(i), tasks: [] });
const create = (c: pg.Client, task: string, i: number): Promise<Created> =>
  callPlan<Created>(c, U, 'create', task, args(i));
const writeMap = (c: pg.Client, task: string, i: number, map: string): Promise<unknown> =>
  callPlan(c, U, 'map', task, { op: 'write', repo_key: key(i), map });

/** The rows AGENT holds: its plans, the plan links of the tenant and its repo maps. */
async function counts(c: pg.Client): Promise<unknown> {
  return (await asOwner(c, U, COUNTS_SQL, [AGENT]))[0];
}

/** Sets the status of one plan as the table owner. */
async function setStatus(c: pg.Client, plan: string, status: string): Promise<void> {
  await asOwner(c, U, 'UPDATE runtime.plan SET status = $2 WHERE id = $1', [plan, status]);
}

describe.skipIf(!dbUrl)('plan functions: the caps of one agent (0179, 0181)', () => {
  it('refuses the open plan over the cap, and a closed plan frees a slot', async () => {
    await planTx(async (c) => {
      const task = await seedTask(c, U, AGENT);
      const plans: string[] = [];
      for (let i = 0; i < MAX_OPEN_PLANS; i += 1) plans.push((await create(c, task, i)).plan.id);
      const before = await counts(c);
      const over = { fn: 'create' as const, taskId: task, args: args(MAX_OPEN_PLANS) };
      await expectRefused(c, U, over, 'plan_limit');
      expect(await counts(c)).toEqual(before);

      const again = await create(c, task, 0);
      expect(again).toMatchObject({ created: false, plan: { id: plans[0] } });
      const other = await seedTask(c, U, OTHER_AGENT);
      expect((await create(c, other, MAX_OPEN_PLANS)).created).toBe(true);

      await setStatus(c, plans[0]!, 'shipped');
      expect((await create(c, task, MAX_OPEN_PLANS)).created).toBe(true);
      await expectRefused(c, U, { ...over, args: args(MAX_OPEN_PLANS + 1) }, 'plan_limit');
      await setStatus(c, plans[1]!, 'abandoned');
      expect((await create(c, task, MAX_OPEN_PLANS + 1)).created).toBe(true);
    });
  });

  it('refuses the repo map over the cap and still overwrites one it holds', async () => {
    await planTx(async (c) => {
      const task = await seedTask(c, U, AGENT);
      for (let i = 0; i < MAX_REPO_MAPS; i += 1) await writeMap(c, task, i, 'src: the code.');
      const before = await counts(c);
      const write = { op: 'write', repo_key: key(MAX_REPO_MAPS), map: 'One more.' };
      await expectRefused(c, U, { fn: 'map', taskId: task, args: write }, 'plan_limit');
      expect(await counts(c)).toEqual(before);

      await writeMap(c, task, 0, 'src: the new code.');
      const read = { op: 'read', repo_key: key(0) };
      expect(await callPlan(c, U, 'map', task, read)).toMatchObject({ map: 'src: the new code.' });
      const other = await seedTask(c, U, OTHER_AGENT);
      await writeMap(c, other, MAX_REPO_MAPS, 'Its own map.');
      expect(await counts(c)).toEqual(before);
    });
  });
});
