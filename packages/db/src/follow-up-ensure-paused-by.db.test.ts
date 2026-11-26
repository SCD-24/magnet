import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { asTenant, dbUrl, fixture, reapplyMigrationSql } from './__fixtures__/db.js';
import {
  asRole,
  callPlan,
  createArgs,
  planTx,
  seedTask,
  setTaskStatus,
  taskItem,
} from './__fixtures__/plan.js';
import { REPO_KEY } from './__fixtures__/repo-checks.js';

/**
 * 0243: plan_follow_up_ensure never switches on a plan routine the user paused (#987), and
 * clears paused_by when it does switch one on.
 */
const MIGRATION_FILE = '0243_follow_up_ensure_paused_by.sql';
const U = fixture('FPA');
const AGENT = fixture('FPB');
const PR_URL = 'https://git.example.org/team/app/pull/9';
const AGENT_PAUSER = `agent:${AGENT}`;
const ENSURE_SQL = 'SELECT scheduling.plan_follow_up_ensure($1, $2, $3, 7, 15) AS r';
const SET_SQL = 'UPDATE scheduling.routine SET enabled = $2, paused_by = $3 WHERE plan_id = $1';
const READ_SQL = 'SELECT enabled, paused_by FROM scheduling.routine WHERE plan_id = $1';

/** Registers the user and the agent: the routine's WITH CHECK reads registry.agent. */
async function register(c: pg.Client): Promise<void> {
  await c.query('RESET ROLE');
  await asTenant(c, U);
  await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [U, `fp-${U}`]);
  const sql = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
  await c.query(sql, [AGENT, U]);
}

/** A plan of AGENT shipped in mode pr, which files its follow-up routine. Returns the plan id. */
async function shipped(c: pg.Client): Promise<string> {
  const lead = await seedTask(c, U, AGENT);
  const args = createArgs({ repo_key: REPO_KEY, tasks: [taskItem('t1')], branch: 'feature/x' });
  const { plan } = await callPlan(c, U, 'create', lead, args);
  await setTaskStatus(c, U, plan.id, 't1', 'done');
  await callPlan(c, U, 'ship', lead, { plan: plan.id, has_pr_tool: true });
  await callPlan(c, U, 'ship', lead, { plan: plan.id, result: { pr_url: PR_URL } });
  return plan.id;
}

/** Puts the plan's routine in a state as its owner: `paused_by` is the pauser of an off routine. */
async function setRoutine(
  c: pg.Client,
  planId: string,
  enabled: boolean,
  pausedBy: string | null,
): Promise<void> {
  await asRole(c, 'scheduling_owner', U);
  await c.query(SET_SQL, [planId, enabled, pausedBy]);
}

/** Calls ensure as the plan functions do and reads back the answer and the routine. */
async function ensure(
  c: pg.Client,
  planId: string,
): Promise<{ answer: boolean; enabled: boolean; pausedBy: string | null }> {
  await asRole(c, 'runtime_owner', U);
  const res = await c.query<{ r: boolean }>(ENSURE_SQL, [planId, AGENT, 'team/app']);
  await asRole(c, 'scheduling_owner', U);
  const row = (await c.query(READ_SQL, [planId])).rows[0] as {
    enabled: boolean;
    paused_by: string | null;
  };
  return { answer: res.rows[0]!.r, enabled: row.enabled, pausedBy: row.paused_by };
}

describe.skipIf(!dbUrl)('follow-up ensure and paused_by (0243, integration)', () => {
  it('leaves a routine the user paused off and answers false', () =>
    planTx(async (c) => {
      await register(c);
      const id = await shipped(c);
      await setRoutine(c, id, false, 'user');
      expect(await ensure(c, id)).toEqual({ answer: false, enabled: false, pausedBy: 'user' });
    }));

  it('switches on a routine an agent paused and clears paused_by', () =>
    planTx(async (c) => {
      await register(c);
      const id = await shipped(c);
      await setRoutine(c, id, false, AGENT_PAUSER);
      expect(await ensure(c, id)).toEqual({ answer: true, enabled: true, pausedBy: null });
    }));

  it('switches on a routine off with no recorded pauser (the plan stop function)', () =>
    planTx(async (c) => {
      await register(c);
      const id = await shipped(c);
      await setRoutine(c, id, false, null);
      expect(await ensure(c, id)).toEqual({ answer: true, enabled: true, pausedBy: null });
    }));

  it('leaves an enabled routine as it is', () =>
    planTx(async (c) => {
      await register(c);
      const id = await shipped(c);
      expect(await ensure(c, id)).toEqual({ answer: true, enabled: true, pausedBy: null });
    }));

  it('re-applies twice in one transaction and still refuses a user pause', () =>
    planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      await register(c);
      const id = await shipped(c);
      await setRoutine(c, id, false, 'user');
      expect((await ensure(c, id)).enabled).toBe(false);
    }));
});
