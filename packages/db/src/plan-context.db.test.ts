import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  PG_INSUFFICIENT_PRIVILEGE,
  dbUrl,
  expectDenied,
  fixture,
  randomUlid,
} from './__fixtures__/db.js';
import {
  PLAN_OWNER_ROLE,
  PLAN_ROLE,
  asRole,
  planTx,
  seedSubAgent,
  seedTask,
} from './__fixtures__/plan.js';

const U = fixture('PCA');
const OTHER = fixture('PCV');
const AGENT = fixture('PCG');
const PUT_SQL = 'SELECT runtime.dev_setting_put($1, $2, $3::jsonb, $4::jsonb)';
const CONTEXT_SQL = 'SELECT runtime.plan_context($1, $2::jsonb) AS r';
const KEYS = [
  'review_mode',
  'plan_approval',
  'verify_attempts',
  'wave_width',
  'force_with_lease',
  'job_minutes_max',
  'rerun_failed',
  'test_first',
  'question_style',
  'map_in_repo',
  'check_budget',
  'affected_tests',
];

type Context = { settings: Record<string, unknown>; tainted: boolean };

/** Writes settings of one scope as the user would, through runtime.dev_setting_put. */
async function put(c: pg.Client, user: string, scope: string, id: string, set: object) {
  await asRole(c, 'platform_api_plans', user);
  await c.query(PUT_SQL, [scope, id, JSON.stringify(set), '[]']);
}

/** Calls runtime.plan_context as the agent worker under `user`. */
async function context(c: pg.Client, user: string, task: string, args: object = {}) {
  await asRole(c, PLAN_ROLE, user);
  return (await c.query<{ r: Context }>(CONTEXT_SQL, [task, JSON.stringify(args)])).rows[0]!.r;
}

describe.skipIf(!dbUrl)('runtime.plan_context (0213, integration)', () => {
  it('answers every key with its default when nothing is stored', () =>
    planTx(async (c) => {
      const task = await seedTask(c, U, AGENT);
      const res = await context(c, U, task);
      expect(res.tainted).toBe(false);
      expect(Object.keys(res.settings).sort()).toEqual([...KEYS].sort());
      expect(res.settings['review_mode']).toBe('before_ship');
      expect(res.settings['plan_approval']).toBe('risky');
      expect(res.settings['verify_attempts']).toBe(3);
      expect(res.settings['wave_width']).toBeNull();
      expect(res.settings['force_with_lease']).toBe(false);
      expect(res.settings['job_minutes_max']).toBe(120);
      expect(res.settings['rerun_failed']).toBe(true);
      expect(res.settings['test_first']).toBe(false);
      expect(res.settings['question_style']).toBe('ask');
      expect(res.settings['map_in_repo']).toBe(false);
      expect(res.settings['check_budget']).toBe('warn');
      expect(res.settings['affected_tests']).toBe(true);
    }));

  it('reads a user value, and an agent value over it', () =>
    planTx(async (c) => {
      const task = await seedTask(c, U, AGENT);
      await put(c, U, 'user', '', { review_mode: 'off', wave_width: 4, test_first: true });
      let res = await context(c, U, task);
      expect(res.settings['review_mode']).toBe('off');
      expect(res.settings['wave_width']).toBe(4);
      expect(res.settings['test_first']).toBe(true);
      await put(c, U, 'agent', AGENT, { review_mode: 'per_wave', verify_attempts: 7 });
      res = await context(c, U, task);
      expect(res.settings['review_mode']).toBe('per_wave');
      expect(res.settings['verify_attempts']).toBe(7);
      expect(res.settings['wave_width']).toBe(4);
    }));

  it("never reads another agent's or another user's row", () =>
    planTx(async (c) => {
      const task = await seedTask(c, U, AGENT);
      await put(c, U, 'agent', fixture('PCZ'), { check_budget: 'fail' });
      await put(c, OTHER, 'user', '', { check_budget: 'off' });
      expect((await context(c, U, task)).settings['check_budget']).toBe('warn');
    }));

  it("a sub-agent's task reads its parent agent's settings", () =>
    planTx(async (c) => {
      const child = await seedSubAgent(c, U, AGENT);
      await put(c, U, 'agent', AGENT, { question_style: 'assume_and_note' });
      expect((await context(c, U, child)).settings['question_style']).toBe('assume_and_note');
    }));

  it('a stored value that does not fit its key reads as the default', () =>
    planTx(async (c) => {
      const task = await seedTask(c, U, AGENT);
      await asRole(c, PLAN_OWNER_ROLE, U);
      const sql = `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
        VALUES ($1, 'user', '', $2, $3::jsonb)`;
      await c.query(sql, [U, 'review_mode', '"sometimes"']);
      await c.query(sql, [U, 'verify_attempts', '99']);
      const res = await context(c, U, task);
      expect(res.settings['review_mode']).toBe('before_ship');
      expect(res.settings['verify_attempts']).toBe(3);
    }));

  it('an unknown task is refused', () =>
    planTx(async (c) => {
      await c.query('SAVEPOINT refused');
      await asRole(c, PLAN_ROLE, U);
      await expect(c.query(CONTEXT_SQL, [randomUlid(), '{}'])).rejects.toMatchObject({
        code: 'P0001',
        message: 'plan_task_unknown',
      });
      await c.query('ROLLBACK TO refused');
      const task = await seedTask(c, OTHER, AGENT);
      await c.query('SAVEPOINT other_user');
      await asRole(c, PLAN_ROLE, U);
      await expect(c.query(CONTEXT_SQL, [task, '{}'])).rejects.toMatchObject({
        message: 'plan_task_unknown',
      });
      await c.query('ROLLBACK TO other_user');
    }));

  it('a missing or foreign plan still answers with the settings', () =>
    planTx(async (c) => {
      const task = await seedTask(c, U, AGENT);
      for (const args of [{ plan: randomUlid() }, { repo_key: 'git.example.org/team/app' }]) {
        expect((await context(c, U, task, args)).settings['job_minutes_max']).toBe(120);
      }
    }));

  it('runtime_service and platform_api_plans are denied', () =>
    planTx(async (c) => {
      const task = await seedTask(c, U, AGENT);
      for (const role of ['runtime_service', 'platform_api_plans']) {
        await asRole(c, role, U);
        await expectDenied(c, CONTEXT_SQL, [task, '{}'], PG_INSUFFICIENT_PRIVILEGE);
      }
    }));
});
