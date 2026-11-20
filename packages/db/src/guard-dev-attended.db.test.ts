import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  PG_INSUFFICIENT_PRIVILEGE,
  TASK_SQL,
  dbUrl,
  expectDenied,
  fixture,
  randomUlid,
} from './__fixtures__/db.js';
import {
  PLAN_OWNER_ROLE,
  PLAN_ROLE,
  asOwner,
  asRole,
  planTx,
  seedSubAgent,
  seedTask,
} from './__fixtures__/plan.js';

const GUARD_ROLE = 'policy_owner';
const U = fixture('GTA');
const OTHER = fixture('GTV');
const ATTENDED_SQL = 'SELECT policy.dev_agent_attended($1) AS a';

/** What to set on a seeded task, as the table owner. */
interface TaskSeed {
  run?: boolean;
  unattended?: boolean;
  status?: string;
}

/** Seeds a task of `agent` for `user` (TASK_SQL gives it agent = user = `id`) and sets columns. */
async function task(c: pg.Client, user: string, seed: TaskSeed = {}): Promise<string> {
  const id = randomUlid();
  await asOwner(c, user, TASK_SQL, [id, user, null]);
  await setColumns(c, user, id, seed);
  return id;
}

/** Sets the run, the unattended flag and the status of task `id` as the table owner. */
async function setColumns(c: pg.Client, user: string, id: string, seed: TaskSeed) {
  await asOwner(
    c,
    user,
    `UPDATE runtime.task SET run_id = $2, unattended = $3, status = $4
     WHERE id = $1 AND user_id = $5`,
    [
      id,
      seed.run === false ? null : randomUlid(),
      seed.unattended ?? false,
      seed.status ?? 'running',
      user,
    ],
  );
}

/** policy.dev_agent_attended as the Guard for `user`. */
async function attended(c: pg.Client, user: string, agent: string): Promise<unknown> {
  await asRole(c, GUARD_ROLE, user);
  return (await c.query<{ a: unknown }>(ATTENDED_SQL, [agent])).rows[0]!.a;
}

describe.skipIf(!dbUrl)('policy.dev_agent_attended (0213, integration)', () => {
  it('one attended open task with a run: true; the same task unattended: false', () =>
    planTx(async (c) => {
      const id = await task(c, U);
      expect(await attended(c, U, U)).toBe(true);
      await setColumns(c, U, id, { unattended: true });
      expect(await attended(c, U, U)).toBe(false);
    }));

  it('no open task, or an open task without a run: false', () =>
    planTx(async (c) => {
      expect(await attended(c, U, U)).toBe(false);
      const id = await task(c, U, { run: false });
      expect(await attended(c, U, U)).toBe(false);
      await setColumns(c, U, id, { status: 'done' });
      expect(await attended(c, U, U)).toBe(false);
    }));

  it('an attended and an unattended task open at once: false', () =>
    planTx(async (c) => {
      await task(c, U);
      await task(c, U, { unattended: true, run: false });
      expect(await attended(c, U, U)).toBe(false);
    }));

  it('a finished unattended task beside an attended open one: true', () =>
    planTx(async (c) => {
      await task(c, U);
      for (const status of ['done', 'failed', 'cancelled']) {
        await task(c, U, { unattended: true, status });
      }
      expect(await attended(c, U, U)).toBe(true);
    }));

  it('an unattended open task of a sub-agent makes the agent unattended', () =>
    planTx(async (c) => {
      await task(c, U);
      const child = await seedSubAgent(c, U, U);
      expect(await attended(c, U, U)).toBe(true);
      await setColumns(c, U, child, { unattended: true });
      expect(await attended(c, U, U)).toBe(false);
    }));

  it("a sub-agent's task with a run alone does not attend the agent", () =>
    planTx(async (c) => {
      const child = await seedSubAgent(c, U, U);
      await setColumns(c, U, child, {});
      expect(await attended(c, U, U)).toBe(false);
    }));

  it("another user's tasks and another agent's tasks never count", () =>
    planTx(async (c) => {
      await task(c, OTHER, { unattended: true });
      await task(c, U);
      expect(await attended(c, U, OTHER)).toBe(false);
      expect(await attended(c, OTHER, OTHER)).toBe(false);
      const other = await seedTask(c, U, fixture('GTZ'));
      await setColumns(c, U, other, { unattended: true });
      expect(await attended(c, U, U)).toBe(true);
    }));

  it('no user, or a text that is not a ULID: false', () =>
    planTx(async (c) => {
      await task(c, U);
      expect(await attended(c, '', U)).toBe(false);
      expect(await attended(c, U, 'not-a-ulid')).toBe(false);
      expect(await attended(c, U, '')).toBe(false);
    }));

  it('runtime_service, agent_worker_plan and platform_api_plans are denied', () =>
    planTx(async (c) => {
      for (const role of ['runtime_service', PLAN_ROLE, 'platform_api_plans']) {
        await asRole(c, role, U);
        await expectDenied(c, ATTENDED_SQL, [U], PG_INSUFFICIENT_PRIVILEGE);
      }
      await asRole(c, PLAN_OWNER_ROLE, U);
    }));
});
