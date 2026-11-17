import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, expectDenied, fixture, randomUlid } from './__fixtures__/db.js';
import {
  asRole,
  callPlan,
  createArgs,
  expectRefused,
  PLAN_OWNER_ROLE,
  readPlan,
  seedTask,
  setTaskStatus,
  taskItem,
  planTx,
} from './__fixtures__/plan.js';

const U = fixture('RA');
const AGENT = fixture('RB');
const PG_CHECK_VIOLATION = '23514';
/** URLs that carry a user or a password before the host, and other schemes. */
const REFUSED_URLS = [
  'https://user:token@host/x',
  'https://host@evil/x',
  'http://example.org/pr/1',
  'javascript:alert(1)',
];
/** URLs without credentials: with a path, and a bare host. */
const ACCEPTED_URLS = ['https://git.example.org/o/r/pull/1', 'https://host'];
const INSERT_PLAN_SQL = `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label,
    request, goal, pr_url) VALUES ($1, $2, $3, $4, 'r', 'Fix the parser.', 'It works.', $5)`;

/** A plan of a fresh task under `repoKey` that is ready to ship as a pull request. */
async function readyPlan(c: pg.Client, repoKey: string): Promise<{ id: string; task: string }> {
  const task = await seedTask(c, U, AGENT);
  const args = createArgs({ repo_key: repoKey, tasks: [taskItem('t1')] });
  const { plan } = await callPlan(c, U, 'create', task, args);
  await setTaskStatus(c, U, plan.id, 't1', 'done');
  const ready = await callPlan(c, U, 'ship', task, { plan: plan.id, has_pr_tool: true });
  expect(ready).toMatchObject({ mode: 'pr', plan: { status: 'ready_to_ship' } });
  return { id: plan.id, task };
}

describe.skipIf(!dbUrl)('plan store: a pr_url holds no credentials (0177, 0181)', () => {
  it('refuses a pr_url with userinfo through plan_ship and leaves the plan as it was', async () => {
    await planTx(async (c) => {
      const plan = await readyPlan(c, 'git.example.org/team/url-0');
      for (const pr_url of REFUSED_URLS) {
        const args = { plan: plan.id, result: { pr_url } };
        await expectRefused(c, U, { fn: 'ship', taskId: plan.task, args }, 'plan_invalid');
      }
      expect(await readPlan(c, U, plan.id)).toMatchObject({
        status: 'ready_to_ship',
        pr_url: null,
      });
    });
  });

  it.each(ACCEPTED_URLS)('ships with the pr_url %s', async (pr_url) => {
    await planTx(async (c) => {
      const plan = await readyPlan(c, 'git.example.org/team/url-1');
      await callPlan(c, U, 'ship', plan.task, { plan: plan.id, result: { pr_url } });
      expect(await readPlan(c, U, plan.id)).toMatchObject({ status: 'shipped', pr_url });
    });
  });

  it('refuses the same URLs through the CHECK of the plan table', async () => {
    await planTx(async (c) => {
      await asRole(c, PLAN_OWNER_ROLE, U);
      const row = (key: string, url: string): unknown[] => [randomUlid(), U, AGENT, key, url];
      for (const [i, url] of REFUSED_URLS.entries()) {
        await expectDenied(c, INSERT_PLAN_SQL, row(`bad-${i}`, url), PG_CHECK_VIOLATION);
      }
      for (const [i, url] of ACCEPTED_URLS.entries()) {
        await c.query(INSERT_PLAN_SQL, row(`good-${i}`, url));
      }
    });
  });
});
