import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { oldDevSettingsTx } from './__fixtures__/old-dev-settings.js';
import { PLAN_OWNER_ROLE, PLAN_ROLE, asRole, planTx } from './__fixtures__/plan.js';
import { seedDevSetting } from './__fixtures__/plan-gate.js';

const FILE = '0201_guard_dev_facts.sql';
const GUARD_ROLE = 'policy_owner';
const U = fixture('GFA');
const OTHER = fixture('GFV');
const CALLER = fixture('GFC');
const GATED = fixture('GFG');
const PLAIN = fixture('GFP');
const KEY = 'git.example.org/team/app';
const BRANCH = 'feature/x';
const SHA = 'a'.repeat(40);
const ACKED = 'b'.repeat(40);
const BASE = 'c'.repeat(40);

const AGENT_SQL = 'SELECT * FROM policy.dev_agent_gate($1)';
const BRANCH_SQL = 'SELECT * FROM policy.dev_branch_gate($1, $2, $3, $4)';
const ANY_SQL = 'SELECT policy.dev_any_gate() AS any';
const PLAN_SQL = `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request,
    goal, status, branch, base_ref, updated_at)
  VALUES ($1, $2, $3, $4, 'app', 'r', 'g', $5, $6, 'main', $7)`;
const GATE_SQL = `INSERT INTO runtime.plan_gate (plan_id, user_id, commit_sha, remote_base_sha,
    state, clauses)
  VALUES ($1, $2, $3, $4, $5, '[]')`;

/** One plan to seed; `at` orders plans, since now() does not move inside one transaction. */
interface PlanSeed {
  agent: string;
  at: string;
  status?: string;
  key?: string;
  branch?: string;
}

/** A row of policy.dev_branch_gate. */
interface BranchGate {
  plan_id: string | null;
  plan_agent_id: string | null;
  plan_status: string | null;
  base_ref: string | null;
  required: boolean;
  gate_state: string | null;
  gate_commit: string | null;
  gate_acked: boolean;
  gate_remote_base: string | null;
}

/** The row with no matching plan. */
const NO_PLAN: Omit<BranchGate, 'required'> = {
  plan_id: null,
  plan_agent_id: null,
  plan_status: null,
  base_ref: null,
  gate_state: null,
  gate_commit: null,
  gate_acked: false,
  gate_remote_base: null,
};

/** Runs one statement as the plan store owner for `user`. */
async function owner(c: pg.Client, user: string, sql: string, params: unknown[]): Promise<void> {
  await asRole(c, PLAN_OWNER_ROLE, user);
  await c.query(sql, params);
}

/** Seeds a dev agent setting of `agent` for `user`. */
function setting(c: pg.Client, user: string, agent: string, gate: boolean, lease = false) {
  return seedDevSetting(c, user, agent, { require_gate: gate, force_with_lease: lease });
}

/** Seeds a plan of `user` and returns its id. */
async function plan(c: pg.Client, user: string, p: PlanSeed): Promise<string> {
  const id = randomUlid();
  const values = [p.status ?? 'open', p.branch ?? BRANCH, p.at];
  await owner(c, user, PLAN_SQL, [id, user, p.agent, p.key ?? KEY, ...values]);
  return id;
}

/** Seeds the gate of `planId`. */
function gate(c: pg.Client, user: string, planId: string, state: string) {
  return owner(c, user, GATE_SQL, [planId, user, SHA, BASE, state]);
}

/** Calls policy.dev_branch_gate as the Guard for `user`. */
async function branchGate(
  c: pg.Client,
  user: string,
  args: { agent?: string; key?: string; branch?: string; fold?: boolean } = {},
): Promise<BranchGate[]> {
  await asRole(c, GUARD_ROLE, user);
  const params = [args.agent ?? CALLER, args.key ?? KEY, args.branch ?? BRANCH, args.fold ?? false];
  return (await c.query<BranchGate>(BRANCH_SQL, params)).rows;
}

/** Calls policy.dev_agent_gate as the Guard for `user`. */
async function agentGate(c: pg.Client, user: string, agent: string) {
  await asRole(c, GUARD_ROLE, user);
  return (await c.query(AGENT_SQL, [agent])).rows;
}

/** Calls policy.dev_any_gate as the Guard for `user`. */
async function anyGate(c: pg.Client, user: string): Promise<unknown> {
  await asRole(c, GUARD_ROLE, user);
  return (await c.query<{ any: unknown }>(ANY_SQL)).rows[0]!.any;
}

describe.skipIf(!dbUrl)('Guard dev gate facts (0201, integration)', () => {
  it('without a setting nothing is required and every answer is one row', async () => {
    await planTx(async (c) => {
      expect(await agentGate(c, U, CALLER)).toEqual([
        { require_gate: false, force_with_lease: false },
      ]);
      expect(await branchGate(c, U)).toEqual([{ ...NO_PLAN, required: false }]);
      expect(await anyGate(c, U)).toBe(false);
      await setting(c, U, CALLER, false, true);
      await plan(c, U, { agent: PLAIN, at: '2026-01-01T00:00:00Z' });
      expect(await agentGate(c, U, CALLER)).toEqual([
        { require_gate: false, force_with_lease: true },
      ]);
      const rows = await branchGate(c, U);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.required).toBe(false);
      expect(await anyGate(c, U)).toBe(false);
    });
  });

  it("the plan agent's setting makes the branch required for another agent", async () => {
    await planTx(async (c) => {
      await setting(c, U, GATED, true);
      const id = await plan(c, U, { agent: GATED, at: '2026-01-01T00:00:00Z' });
      expect(await branchGate(c, U)).toEqual([
        {
          ...NO_PLAN,
          plan_id: id,
          plan_agent_id: GATED,
          plan_status: 'open',
          base_ref: 'main',
          required: true,
        },
      ]);
      expect(await agentGate(c, U, GATED)).toEqual([
        { require_gate: true, force_with_lease: false },
      ]);
      expect(await anyGate(c, U)).toBe(true);
    });
  });

  it("the calling agent's own setting makes the branch required", async () => {
    await planTx(async (c) => {
      await setting(c, U, CALLER, true);
      expect(await branchGate(c, U)).toEqual([{ ...NO_PLAN, required: true }]);
      await plan(c, U, { agent: PLAIN, at: '2026-01-01T00:00:00Z' });
      expect((await branchGate(c, U))[0]!.required).toBe(true);
    });
  });

  it('skips an abandoned plan and returns the next newest', async () => {
    await planTx(async (c) => {
      const older = await plan(c, U, { agent: PLAIN, at: '2026-01-01T00:00:00Z' });
      await plan(c, U, { agent: PLAIN, at: '2026-01-02T00:00:00Z', status: 'abandoned' });
      await plan(c, U, { agent: GATED, at: '2026-01-03T00:00:00Z', status: 'abandoned' });
      await setting(c, U, GATED, true);
      const rows = await branchGate(c, U);
      expect(rows.map((r) => [r.plan_id, r.required])).toEqual([[older, false]]);
    });
  });

  it('an older plan of a gated agent makes the branch required', async () => {
    await planTx(async (c) => {
      await setting(c, U, GATED, true);
      await plan(c, U, { agent: GATED, at: '2026-01-01T00:00:00Z', status: 'shipped' });
      const newest = await plan(c, U, { agent: PLAIN, at: '2026-01-02T00:00:00Z' });
      const rows = await branchGate(c, U);
      expect(rows.map((r) => [r.plan_id, r.plan_agent_id, r.required])).toEqual([
        [newest, PLAIN, true],
      ]);
    });
  });

  it('orders plans of the same time by id', async () => {
    await planTx(async (c) => {
      const at = '2026-01-01T00:00:00Z';
      const a = await plan(c, U, { agent: PLAIN, at, status: 'shipped' });
      const b = await plan(c, U, { agent: GATED, at, status: 'shipped' });
      const rows = await branchGate(c, U);
      expect(rows.map((r) => r.plan_id)).toEqual([a > b ? a : b]);
    });
  });

  it('returns the gate state, commit and remote base, acked only on its commit', async () => {
    await planTx(async (c) => {
      const id = await plan(c, U, { agent: PLAIN, at: '2026-01-01T00:00:00Z' });
      await gate(c, U, id, 'needs_ack');
      const pick = (r: BranchGate) => [
        r.gate_state,
        r.gate_commit,
        r.gate_remote_base,
        r.gate_acked,
      ];
      expect((await branchGate(c, U)).map(pick)).toEqual([['needs_ack', SHA, BASE, false]]);
      const ack =
        'UPDATE runtime.plan_gate SET acked_commit = $2, acked_at = now() WHERE plan_id = $1';
      await owner(c, U, ack, [id, ACKED]);
      expect((await branchGate(c, U)).map(pick)).toEqual([['needs_ack', SHA, BASE, false]]);
      await owner(c, U, ack, [id, SHA]);
      expect((await branchGate(c, U)).map(pick)).toEqual([['needs_ack', SHA, BASE, true]]);
    });
  });

  it('reports a passed gate as passed only while the plan is ready to ship or shipped', async () => {
    await planTx(async (c) => {
      const id = await plan(c, U, { agent: PLAIN, at: '2026-01-01T00:00:00Z' });
      await gate(c, U, id, 'passed');
      const status = 'UPDATE runtime.plan SET status = $2 WHERE id = $1';
      const expected: [string, string][] = [
        ['ready_to_ship', 'passed'],
        ['shipped', 'passed'],
        ['open', 'stale'],
        ['paused', 'stale'],
        ['needs_user', 'stale'],
      ];
      for (const [planStatus, state] of expected) {
        await owner(c, U, status, [id, planStatus]);
        expect((await branchGate(c, U)).map((r) => r.gate_state)).toEqual([state]);
      }
      await owner(c, U, 'UPDATE runtime.plan_gate SET state = $2 WHERE plan_id = $1', [
        id,
        'failed',
      ]);
      expect((await branchGate(c, U)).map((r) => r.gate_state)).toEqual(['failed']);
    });
  });

  it('folds the case of the repo key only when asked, never of the branch', async () => {
    await planTx(async (c) => {
      const id = await plan(c, U, {
        agent: PLAIN,
        at: '2026-01-01T00:00:00Z',
        key: 'git.example.org/Team/App',
        branch: 'Feature/X',
      });
      const ids = async (args: { key: string; branch: string; fold: boolean }) =>
        (await branchGate(c, U, args)).map((r) => r.plan_id);
      expect(await ids({ key: KEY, branch: 'Feature/X', fold: true })).toEqual([id]);
      expect(await ids({ key: KEY, branch: 'Feature/X', fold: false })).toEqual([null]);
      expect(await ids({ key: KEY, branch: 'feature/x', fold: true })).toEqual([null]);
      const exact = { key: 'git.example.org/Team/App', branch: 'Feature/X', fold: false };
      expect(await ids(exact)).toEqual([id]);
    });
  });

  it("another user's plans and settings are invisible", async () => {
    await planTx(async (c) => {
      await setting(c, OTHER, GATED, true, true);
      await plan(c, OTHER, { agent: GATED, at: '2026-01-01T00:00:00Z' });
      expect(await branchGate(c, U, { agent: GATED })).toEqual([{ ...NO_PLAN, required: false }]);
      expect(await agentGate(c, U, GATED)).toEqual([
        { require_gate: false, force_with_lease: false },
      ]);
      expect(await anyGate(c, U)).toBe(false);
    });
  });

  it('returns no row, and dev_any_gate NULL, without a user', async () => {
    await planTx(async (c) => {
      await setting(c, U, CALLER, true, true);
      await plan(c, U, { agent: CALLER, at: '2026-01-01T00:00:00Z' });
      for (const user of [NO_TENANT, U]) {
        const one = user === U ? 1 : 0;
        await asTenant(c, user);
        await c.query('RESET ROLE');
        await c.query(`SET LOCAL ROLE ${GUARD_ROLE}`);
        expect((await c.query(AGENT_SQL, [CALLER])).rows).toHaveLength(one);
        const rows = (await c.query(BRANCH_SQL, [CALLER, KEY, BRANCH, true])).rows;
        expect(rows).toHaveLength(one);
        expect((await c.query(ANY_SQL)).rows).toEqual([{ any: user === U ? true : null }]);
      }
    });
  });

  it('only the Guard role may execute them', async () => {
    await planTx(async (c) => {
      const calls: [string, unknown[]][] = [
        [AGENT_SQL, [CALLER]],
        [BRANCH_SQL, [CALLER, KEY, BRANCH, false]],
        [ANY_SQL, []],
      ];
      for (const role of [PLAN_ROLE, 'runtime_service', 'platform_api_plans']) {
        await asRole(c, role, U);
        for (const [sql, params] of calls) {
          await expectDenied(c, sql, params, PG_INSUFFICIENT_PRIVILEGE);
        }
      }
    });
  });

  it('re-applies cleanly twice on top of an already migrated database', async () => {
    await oldDevSettingsTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      expect(await anyGate(c, U)).toBe(false);
    });
  });
});
