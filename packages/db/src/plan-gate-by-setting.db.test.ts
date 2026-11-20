import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  dbUrl,
  expectDenied,
  fixture,
  PG_INSUFFICIENT_PRIVILEGE,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { asOwner, asRole, planTx, setTaskStatus, type PlanArgs } from './__fixtures__/plan.js';
import {
  type Clause,
  clause,
  facts,
  failing,
  finishGate,
  type GateAnswer,
  type GatePlan,
  OTHER_COMMIT,
  seedGatePlan,
  seedGateRun,
} from './__fixtures__/plan-gate.js';
import { insertRow, REPO_KEY, RUNTIME_ROLE } from './__fixtures__/repo-checks.js';

const MIGRATION_FILE = '0211_gate_by_setting.sql';
const U = fixture('GSA');
const AGENT = fixture('GSC');
const SETTINGS_ROLE = 'platform_api_plans';
const GUARD_ROLE = 'policy_owner';
const PUT_SQL = "SELECT runtime.dev_setting_put($1, $2, $3::jsonb, '[]'::jsonb)";
const BRANCH_SQL = 'SELECT gate_acked FROM policy.dev_branch_gate($1, $2, $3, false)';
const OFF = { ok: true, off: true, detail: 'off by setting' };
const RISK = { risk: { deletes_data: true } };
const CLAUSE_IDS = [
  'tasks',
  'checks',
  'review',
  'findings',
  'secrets',
  'base',
  'approval',
  'check_files',
];

type Row = Record<string, unknown>;
type Breaker = (c: pg.Client, p: GatePlan) => Promise<Row>;
/** The answer of plan_gate_finish with the gate's `reduced` and each clause's `off`. */
type Answer = Omit<GateAnswer, 'gate'> & {
  gate: Omit<GateAnswer['gate'], 'clauses'> & {
    clauses: (Clause & { off?: boolean })[];
    reduced: boolean;
  };
};

const owner = (c: pg.Client, sql: string, params: unknown[]): Promise<Row[]> =>
  asOwner(c, U, sql, params);

/** For each clause, a change of a ready plan that makes that clause, and only it, fail. */
const BREAKERS: Record<string, Breaker> = {
  tasks: async (c, p) => {
    await setTaskStatus(c, U, p.planId, 't1', 'started');
    return facts();
  },
  checks: async (c, p) => {
    const sql =
      "UPDATE runtime.verify_run SET commit_sha = $2 WHERE plan_id = $1 AND kind = 'verify'";
    await owner(c, sql, [p.planId, OTHER_COMMIT]);
    return facts();
  },
  review: async (c, p) => {
    await owner(c, "UPDATE runtime.plan_review SET verdict = 'changes_requested' WHERE id = $1", [
      p.reviewId,
    ]);
    return facts();
  },
  findings: async (c, p) => {
    const row = { id: randomUlid(), plan_id: p.planId, user_id: U, review_id: p.reviewId };
    await insertRow(c, U, 'plan_finding', { ...row, severity: 'blocking', text: 'Breaks.' });
    return facts();
  },
  secrets: () => Promise.resolve(facts({ secrets_clean: false, secrets_count: 2 })),
  base: () => Promise.resolve(facts({ base_is_ancestor: false })),
  approval: async (c, p) => {
    await owner(c, 'UPDATE runtime.plan SET approval_required = true WHERE id = $1', [p.planId]);
    return facts();
  },
  check_files: () => Promise.resolve(facts({ check_files: ['package.json'] })),
};

/** Writes settings of one scope as the user, through the Platform API's function. */
async function put(c: pg.Client, scope: 'user' | 'agent', set: PlanArgs): Promise<void> {
  await asRole(c, SETTINGS_ROLE, U);
  await c.query(PUT_SQL, [scope, scope === 'agent' ? AGENT : '', JSON.stringify(set)]);
}

/** Seeds a plan of AGENT whose gate passes, with the gate required. */
async function seed(c: pg.Client, extra: PlanArgs = {}): Promise<GatePlan> {
  await put(c, 'agent', { require_gate: true });
  return seedGatePlan(c, U, AGENT, extra);
}

/** Breaks the clause `broken` (if any) of `p` and finishes a new gate run of it. */
async function finish(c: pg.Client, p: GatePlan, broken?: string): Promise<Answer> {
  const run = await seedGateRun(c, U, { agentId: AGENT, planId: p.planId });
  const f = broken ? await BREAKERS[broken]!(c, p) : facts();
  return (await finishGate(c, U, run, f)) as Answer;
}

/** Seeds a gated plan of AGENT, breaks the clause `broken` (if any) and finishes its gate. */
async function gate(c: pg.Client, broken?: string, extra: PlanArgs = {}): Promise<Answer> {
  return finish(c, await seed(c, extra), broken);
}

/** The Guard's gate_acked of the plan on REPO_KEY and branch feature/x. */
async function guardAcked(c: pg.Client): Promise<unknown> {
  await asRole(c, GUARD_ROLE, U);
  return (await c.query(BRANCH_SQL, [AGENT, REPO_KEY, 'feature/x'])).rows[0]!['gate_acked'];
}

/** Expects a gate answer that passed only because `id` is off. */
function expectPassedOff(res: Answer, id: string): void {
  expect(res).toMatchObject({ required: true, ready: true, gate: { state: 'passed' } });
  expect(res.gate.reduced).toBe(true);
  expect(clause(res, id)).toEqual({ id, ...OFF });
  expect(res.gate.clauses.filter((x) => x.off).map((x) => x.id)).toEqual([id]);
}

describe.skipIf(!dbUrl)('plan gate by setting (0211, integration)', () => {
  for (const id of ['checks', 'findings', 'base', 'check_files']) {
    it(`passes a gate failing only on ${id} when the agent switched ${id} off`, () =>
      planTx(async (c) => {
        await put(c, 'agent', { gate_clauses_off: [id] });
        const res = await gate(c, id);
        expectPassedOff(res, id);
        const stored = await owner(c, 'SELECT clauses FROM runtime.plan_gate WHERE plan_id = $1', [
          res.plan.id,
        ]);
        const clauses = stored[0]!['clauses'] as Row[];
        expect(clauses.find((x) => x['id'] === id)).toEqual({ id, ...OFF });
      }));
  }

  for (const id of ['tasks', 'secrets', 'approval']) {
    it(`ignores ${id} in the stored list: the gate still fails on it`, () =>
      planTx(async (c) => {
        await put(c, 'agent', { gate_clauses_off: [id] });
        const res = await gate(c, id);
        expect(failing(res)).toEqual([id]);
        expect(res).toMatchObject({ ready: false, gate: { state: 'failed', reduced: false } });
        expect(res.gate.clauses.some((x) => x.off)).toBe(false);
      }));
  }

  it('drops the review clause under review_mode off and keeps it otherwise', () =>
    planTx(async (c) => {
      const p = await seed(c);
      for (const mode of ['per_wave', 'before_ship']) {
        await put(c, 'agent', { review_mode: mode });
        const res = await finish(c, p, 'review');
        expect(failing(res)).toEqual(['review']);
        expect(res.gate.reduced).toBe(false);
      }
      await put(c, 'agent', { review_mode: 'off' });
      expectPassedOff(await finish(c, p, 'review'), 'review');
    }));

  it("reads the agent's own list over the user's", () =>
    planTx(async (c) => {
      await put(c, 'user', { gate_clauses_off: ['checks'] });
      await put(c, 'agent', { gate_clauses_off: ['base'] });
      const res = await gate(c, 'checks');
      expect(failing(res)).toEqual(['checks']);
      expect(clause(res, 'base')).toEqual({ id: 'base', ...OFF });
      expect(res.gate.reduced).toBe(true);
    }));

  it('switches nothing off for a stored string instead of a list', () =>
    planTx(async (c) => {
      await put(c, 'agent', { gate_clauses_off: 'checks' });
      const res = await gate(c, 'checks');
      expect(failing(res)).toEqual(['checks']);
      expect(res.gate.reduced).toBe(false);
    }));

  it("stores approval off for a risky plan under plan_approval 'never'", () =>
    planTx(async (c) => {
      await put(c, 'agent', { plan_approval: 'never' });
      const res = await gate(c, undefined, RISK);
      expectPassedOff(res, 'approval');
      expect(await guardAcked(c)).toBe(true);
    }));

  it("evaluates approval as before for a plan without a risk flag under 'never'", () =>
    planTx(async (c) => {
      await put(c, 'agent', { plan_approval: 'never' });
      const res = await gate(c);
      expect(clause(res, 'approval')).toEqual({
        id: 'approval',
        ok: true,
        detail: 'the plan needs no approval',
      });
      expect(res).toMatchObject({ ready: true, gate: { state: 'passed', reduced: false } });
    }));

  for (const mode of ['risky', 'always']) {
    it(`switches nothing off for a risky plan under plan_approval '${mode}'`, () =>
      planTx(async (c) => {
        await put(c, 'agent', { plan_approval: mode });
        const res = await gate(c, undefined, RISK);
        expect(clause(res, 'approval')).toEqual({
          id: 'approval',
          ok: false,
          detail: "the plan waits for the user's approval",
        });
        expect(res).toMatchObject({ ready: false, gate: { state: 'failed', reduced: false } });
      }));
  }

  it('satisfies the checks clause with no_checks set through repo_setting_set', () =>
    planTx(async (c) => {
      const p = await seed(c);
      await owner(c, "DELETE FROM runtime.verify_run WHERE plan_id = $1 AND kind = 'verify'", [
        p.planId,
      ]);
      await asRole(c, SETTINGS_ROLE, U);
      await c.query('SELECT runtime.repo_setting_set($1, true)', [REPO_KEY]);
      const res = await finish(c, p);
      expect(clause(res, 'checks')).toEqual({
        id: 'checks',
        ok: true,
        detail: 'the user set this repository to have no checks',
      });
      expect(res).toMatchObject({ ready: true, gate: { state: 'passed', reduced: false } });
    }));

  it('tells the Guard a reduced gate is acknowledged and a full passed gate is not', () =>
    planTx(async (c) => {
      const full = await gate(c);
      expect(full).toMatchObject({ ready: true, gate: { state: 'passed', reduced: false } });
      expect(await guardAcked(c)).toBe(false);
      await owner(c, "UPDATE runtime.plan SET status = 'abandoned' WHERE id = $1", [full.plan.id]);
      await put(c, 'agent', { gate_clauses_off: ['findings'] });
      expectPassedOff(await gate(c, 'findings'), 'findings');
      expect(await guardAcked(c)).toBe(true);
    }));

  it('answers as before plus reduced false under the default settings', () =>
    planTx(async (c) => {
      const res = await gate(c);
      expect(res).toMatchObject({ required: true, ready: true, mode: 'push-only' });
      expect(res.gate).toMatchObject({ state: 'passed', check_files: [], reduced: false });
      expect(Object.keys(res.gate).sort()).toEqual([
        'check_files',
        'clauses',
        'commit',
        'reduced',
        'state',
      ]);
      expect(res.gate.clauses.map((x) => [x.id, x.ok])).toEqual(CLAUSE_IDS.map((x) => [x, true]));
      expect(res.gate.clauses.every((x) => Object.keys(x).length === 3)).toBe(true);
    }));

  it('lets nobody execute the store clauses helper', () =>
    planTx(async (c) => {
      for (const role of [RUNTIME_ROLE, SETTINGS_ROLE, 'agent_worker_plan']) {
        await asRole(c, role, U);
        const sql = 'SELECT runtime.plan_gate_store_clauses(NULL::runtime.plan, $1)';
        await expectDenied(c, sql, ['x'], PG_INSUFFICIENT_PRIVILEGE);
      }
    }));

  it('re-applies twice in one transaction and still computes the reduced gate', () =>
    planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      await put(c, 'agent', { gate_clauses_off: ['base'] });
      expectPassedOff(await gate(c, 'base'), 'base');
    }));
});
