import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { dbUrl, fixture, reapplyMigrationSql } from './__fixtures__/db.js';
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  expectRefused,
  PLAN_REFUSAL_STATE,
  type PlanArgs,
  planTx,
  readPlan,
  seedTask,
} from './__fixtures__/plan.js';
import {
  facts,
  finishGate,
  HEAD,
  readRun,
  seedDevSetting,
  seedGatePlan,
  seedGateRun,
} from './__fixtures__/plan-gate.js';
import { RUNTIME_ROLE } from './__fixtures__/repo-checks.js';

const MIGRATION_FILE = '0204_push_facts_branch_rules.sql';
const U = fixture('PW');
const OTHER_USER = fixture('PV');
const AGENT = fixture('PA');
const AGENT_2 = fixture('PB');
const AGENT_3 = fixture('PC');
const KEY = 'git.example.org/team/app';
const HOST = 'git.example.org';
const LOCAL_KEY = `local:${AGENT}:~/work/app`;
const GUARD_ROLE = 'policy_owner';

type Row = Record<string, unknown>;

/** A lead task of `agent` and a plan it created with `extra` over the default arguments. */
async function plan(
  c: pg.Client,
  agent: string,
  extra: PlanArgs = {},
  user = U,
): Promise<{ lead: string; id: string }> {
  const lead = await seedTask(c, user, agent);
  const { plan: p } = await callPlan(c, user, 'create', lead, createArgs(extra));
  return { lead, id: p.id };
}

/** Sets the status of a plan as the owner. */
async function setStatus(c: pg.Client, id: string, status: string): Promise<void> {
  await asOwner(c, U, 'UPDATE runtime.plan SET status = $2 WHERE id = $1', [id, status]);
}

/** The rows of a policy function as the Guard's role under `user`. */
async function guard(c: pg.Client, user: string, sql: string, params: unknown[]): Promise<Row[]> {
  await asRole(c, GUARD_ROLE, user);
  return (await c.query(sql, params)).rows;
}

const pushPlans = (c: pg.Client, host: string, user = U): Promise<Row[]> =>
  guard(c, user, 'SELECT * FROM policy.dev_push_plans($1, $2) ORDER BY branch', [AGENT, host]);

const hosts = async (c: pg.Client, user = U): Promise<string[]> =>
  (await guard(c, user, 'SELECT h FROM policy.dev_plan_hosts($1) h ORDER BY h', [AGENT])).map(
    (r) => r['h'] as string,
  );

/** Expects a create of `agent` with `extra` to be refused with `code`. */
async function createRefused(
  c: pg.Client,
  agent: string,
  extra: PlanArgs,
  code: string,
): Promise<void> {
  const lead = await seedTask(c, U, agent);
  await expectRefused(c, U, { fn: 'create', taskId: lead, args: createArgs(extra) }, code);
}

describe.skipIf(!dbUrl)('push facts and plan branch rules 0204 (integration)', () => {
  it("lists every non-abandoned plan of the user on a host, for the Guard's role only", async () => {
    await planTx(async (c) => {
      await plan(c, AGENT, { branch: 'feature/a', base_ref: 'main' });
      const shipped = await plan(c, AGENT_2, { branch: 'feature/b', repo_key: `${KEY}-2` });
      await setStatus(c, shipped.id, 'shipped');
      const gone = await plan(c, AGENT_2, { branch: 'feature/c', repo_key: `${KEY}-3` });
      await setStatus(c, gone.id, 'abandoned');
      await plan(c, AGENT, { branch: 'feature/d', repo_key: 'git.example.org:8443/team/app' });
      await plan(c, AGENT, { branch: 'feature/e', repo_key: LOCAL_KEY });
      await plan(c, AGENT, { branch: 'feature/f', repo_key: 'code.example.net/team/app' });
      await plan(c, AGENT, { branch: 'feature/g' }, OTHER_USER);

      expect(await pushPlans(c, 'GIT.Example.org')).toEqual([
        {
          repo_key: KEY,
          plan_agent_id: AGENT,
          branch: 'feature/a',
          base_ref: 'main',
          status: 'open',
          gate_commit: null,
        },
        {
          repo_key: `${KEY}-2`,
          plan_agent_id: AGENT_2,
          branch: 'feature/b',
          base_ref: null,
          status: 'shipped',
          gate_commit: null,
        },
      ]);
      expect(await pushPlans(c, 'git.example.org:8443')).toEqual([]);
      expect(await pushPlans(c, HOST, OTHER_USER)).toHaveLength(1);
      expect(await pushPlans(c, HOST, '')).toEqual([]);
      expect(await hosts(c)).toEqual(['code.example.net', HOST, 'git.example.org:8443']);
      expect(await hosts(c, '')).toEqual([]);

      for (const role of ['runtime_service', 'agent_worker_plan', 'platform_api_plans']) {
        await asRole(c, role, U);
        await c.query('SAVEPOINT denied');
        await expect(c.query('SELECT policy.dev_plan_hosts($1)', [AGENT])).rejects.toMatchObject({
          code: '42501',
        });
        await c.query('ROLLBACK TO denied');
      }
    });
  });

  it('gives the gate commit only for a passed gate of a ready_to_ship plan', async () => {
    await planTx(async (c) => {
      await seedDevSetting(c, U, AGENT);
      const p = await seedGatePlan(c, U, AGENT);
      const failed = await seedGateRun(c, U, { agentId: AGENT, planId: p.planId });
      await finishGate(c, U, failed, facts({ secrets_clean: false, secrets_count: 1 }));
      const commitOf = async (): Promise<unknown> => (await pushPlans(c, HOST))[0]?.['gate_commit'];
      expect(await commitOf()).toBeNull();
      const run = await seedGateRun(c, U, { agentId: AGENT, planId: p.planId });
      expect((await finishGate(c, U, run, facts())).ready).toBe(true);
      expect(await commitOf()).toBe(HEAD);
      await setStatus(c, p.planId, 'shipped');
      expect(await commitOf()).toBeNull();
    });
  });

  it.each([
    ['main', 'main'],
    ['origin/main', 'main'],
    ['refs/heads/main', 'main'],
    ['main', 'refs/heads/origin/main'],
  ])('refuses a plan whose branch %s is its base ref %s, on create and update', async (b, r) => {
    await planTx(async (c) => {
      await createRefused(c, AGENT, { branch: b, base_ref: r }, 'plan_branch_is_base');
      const p = await plan(c, AGENT, { branch: 'feature/x', base_ref: r });
      const update = { fn: 'update' as const, taskId: p.lead, args: { plan: p.id, branch: b } };
      await expectRefused(c, U, update, 'plan_branch_is_base');
      const base = { ...update, args: { plan: p.id, base_ref: 'feature/x' } };
      await expectRefused(c, U, base, 'plan_branch_is_base');
      expect(await readPlan(c, U, p.id)).toMatchObject({ branch: 'feature/x', base_ref: r });
    });
  });

  it('leaves a row that already breaks a rule alone until it is written so again', async () => {
    await planTx(async (c) => {
      const p = await plan(c, AGENT, { branch: 'feature/x', base_ref: 'main' });
      await asRole(c, 'runtime_owner', U);
      await c.query('ALTER TABLE runtime.plan DISABLE TRIGGER plan_branch_rules');
      await c.query('UPDATE runtime.plan SET base_ref = $2 WHERE id = $1', [p.id, 'feature/x']);
      await c.query('ALTER TABLE runtime.plan ENABLE TRIGGER plan_branch_rules');
      const args = { plan: p.id, goal: 'The parser accepts empty input and spaces.' };
      await callPlan(c, U, 'update', p.lead, args);
      await callPlan(c, U, 'state', p.lead, { plan: p.id, to: 'abandon' });
      const reopen = { fn: 'state' as const, taskId: p.lead, args: { plan: p.id, to: 'reopen' } };
      await expectRefused(c, U, reopen, 'plan_branch_is_base');
    });
  });

  it('refuses a second live plan on one branch across agents until the first is closed', async () => {
    await planTx(async (c) => {
      const first = await plan(c, AGENT, { branch: 'feature/x' });
      await createRefused(c, AGENT_2, { branch: 'origin/feature/x' }, 'plan_branch_taken');
      const other = await plan(c, AGENT_2, { branch: 'feature/y' });
      const move = { fn: 'update' as const, taskId: other.lead, args: { plan: other.id } };
      await expectRefused(
        c,
        U,
        { ...move, args: { plan: other.id, branch: 'feature/x' } },
        'plan_branch_taken',
      );
      for (const status of ['paused', 'needs_user', 'ready_to_ship']) {
        await setStatus(c, first.id, status);
        await createRefused(c, AGENT_3, { branch: 'feature/x' }, 'plan_branch_taken');
      }
      await callPlan(c, U, 'state', first.lead, { plan: first.id, to: 'abandon' });
      await callPlan(c, U, 'update', other.lead, { plan: other.id, branch: 'feature/x' });
      expect(await readPlan(c, U, other.id)).toMatchObject({ branch: 'feature/x' });
      await callPlan(c, U, 'state', other.lead, { plan: other.id, to: 'abandon' });

      const shipped = await plan(c, AGENT, { branch: 'feature/z', repo_key: `${KEY}-z` });
      await setStatus(c, shipped.id, 'shipped');
      await plan(c, AGENT_2, { branch: 'feature/z', repo_key: `${KEY}-z` });
      const reopen = { plan: shipped.id, to: 'reopen' };
      await expectRefused(
        c,
        U,
        { fn: 'state', taskId: shipped.lead, args: reopen },
        'plan_branch_taken',
      );
      expect(await readPlan(c, U, shipped.id)).toMatchObject({ status: 'shipped' });
      await plan(c, AGENT_2, { branch: 'feature/x' }, OTHER_USER);
    });
  });

  it('refuses a branch change once the plan has a gate row, on any key', async () => {
    await planTx(async (c) => {
      for (const key of [KEY, LOCAL_KEY]) {
        const p = await seedGatePlan(c, U, AGENT, { repo_key: key });
        const run = await seedGateRun(c, U, { agentId: AGENT, planId: p.planId });
        await finishGate(c, U, run, facts({ secrets_clean: false, secrets_count: 1 }));
        await callPlan(c, U, 'update', p.lead, { plan: p.planId, goal: 'Same branch, new goal.' });
        const args = { plan: p.planId, branch: 'feature/y' };
        await expectRefused(c, U, { fn: 'update', taskId: p.lead, args }, 'plan_branch_frozen');
        expect(await readPlan(c, U, p.planId)).toMatchObject({ branch: 'feature/x' });
        await setStatus(c, p.planId, 'abandoned');
      }
    });
  });

  it('exempts a local key from the base and taken rules', async () => {
    await planTx(async (c) => {
      const local = { repo_key: LOCAL_KEY, branch: 'main', base_ref: 'origin/main' };
      await plan(c, AGENT, local);
      await plan(c, AGENT_2, local);
      expect(await pushPlans(c, HOST)).toEqual([]);
    });
  });

  it('fails a gate run whose ready_to_ship move meets a taken branch', async () => {
    await planTx(async (c) => {
      const p = await seedGatePlan(c, U, AGENT);
      await asRole(c, 'runtime_owner', U);
      await c.query('ALTER TABLE runtime.plan DISABLE TRIGGER plan_branch_rules');
      await plan(c, AGENT_2, { branch: 'feature/x' });
      await asRole(c, 'runtime_owner', U);
      await c.query('ALTER TABLE runtime.plan ENABLE TRIGGER plan_branch_rules');
      const run = await seedGateRun(c, U, { agentId: AGENT, planId: p.planId });
      await c.query('SAVEPOINT gate');
      await expect(finishGate(c, U, run, facts())).rejects.toMatchObject({
        code: PLAN_REFUSAL_STATE,
        message: 'plan_branch_taken',
      });
      await c.query('ROLLBACK TO gate');
      expect(await readPlan(c, U, p.planId)).toMatchObject({ status: 'open' });
      await asRole(c, RUNTIME_ROLE, U);
      await c.query('SELECT runtime.plan_run_fail($1, $2, $3)', [
        run,
        'failed',
        'plan_branch_taken',
      ]);
      expect(await readRun(c, U, run)).toMatchObject({
        state: 'failed',
        error: 'plan_branch_taken',
      });
    });
  });

  it('normalises one refs/heads/ and one origin/ prefix only', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', U);
      const res = await c.query<{ r: string }>(
        `SELECT runtime.plan_ref_norm(x) AS r FROM unnest($1::text[]) WITH ORDINALITY AS t(x, o)
          ORDER BY o`,
        [['refs/heads/origin/main', 'origin/origin/main', 'refs/heads/refs/heads/x', 'Main']],
      );
      expect(res.rows.map((r) => r.r)).toEqual(['main', 'origin/main', 'refs/heads/x', 'Main']);
      await asRole(c, 'agent_worker_plan', U);
      await c.query('SAVEPOINT denied');
      await expect(c.query("SELECT runtime.plan_ref_norm('x')")).rejects.toMatchObject({
        code: '42501',
      });
      await c.query('ROLLBACK TO denied');
    });
  });

  it('applies twice without changing anything', async () => {
    await planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      const triggers = await c.query(
        `SELECT 1 FROM pg_trigger WHERE tgrelid = 'runtime.plan'::regclass
          AND tgname = 'plan_branch_rules'`,
      );
      expect(triggers.rowCount).toBe(1);
      await plan(c, AGENT, { branch: 'feature/x' });
      await createRefused(c, AGENT_2, { branch: 'feature/x' }, 'plan_branch_taken');
    });
  });
});
