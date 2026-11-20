import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  dbUrl,
  expectDenied,
  fixture,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { PLAN_ROLE, asRole, planTx } from './__fixtures__/plan.js';

const FILE = '0198_dev_gate_store.sql';
const PG_CHECK_VIOLATION = '23514';
const AGENT = fixture('DG1');
const SHA = 'a'.repeat(40);
const SHA256 = 'b'.repeat(64);
const READ_ROLES = ['runtime_service', 'platform_api_plans'];

const SETTING_SQL = `INSERT INTO runtime.dev_agent_setting (user_id, agent_id) VALUES ($1, $2)`;
const PLAN_SQL = `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal)
  VALUES ($1, $2, $3, 'git.example.org/team/app', 'app', 'r', 'g')`;
const GATE_SQL = `INSERT INTO runtime.plan_gate (plan_id, user_id, commit_sha, state, clauses)
  VALUES ($1, $2, $3, 'passed', '[]')`;
const PR_SETTING_SQL = `INSERT INTO policy.pr_approval_setting (user_id, open_pr, merge_pr)
  VALUES ($1, $2, $3)`;
const NOTICE_SQL = `INSERT INTO policy.pr_block_notice (id, user_id, agent_id, role, reason)
  VALUES ($1, $2, $3, $4, $5)`;
const APPROVAL_SQL = `INSERT INTO policy.approval (id, user_id, status, action_hash, risk_class)
  VALUES ($1, $2, 'pending', '\\x00', 'low')`;

/** Runs `sql` as `role` for `user`. */
async function as(c: pg.Client, role: string, user: string, sql: string, params: unknown[] = []) {
  await asRole(c, role, user);
  return (await c.query(sql, params)).rows as Record<string, unknown>[];
}

/** Seeds a plan and its gate for `user` as the owner and returns the plan id. */
async function seedGate(c: pg.Client, user: string): Promise<string> {
  const plan = randomUlid();
  await as(c, 'runtime_owner', user, PLAN_SQL, [plan, user, AGENT]);
  await c.query(GATE_SQL, [plan, user, SHA]);
  return plan;
}

/** Seeds one row of each of the four tables for `user`; returns the plan id. */
async function seedAll(c: pg.Client, user: string): Promise<string> {
  const plan = await seedGate(c, user);
  await c.query(SETTING_SQL, [user, AGENT]);
  await as(c, 'policy_owner', user, PR_SETTING_SQL, [user, 'ask', 'ask']);
  await c.query(NOTICE_SQL, [randomUlid(), user, AGENT, 'open_pr', 'gate_failed']);
  return plan;
}

describe.skipIf(!dbUrl)('dev gate store (0198, integration)', () => {
  it('forces row-level security and owns each table as specified', async () => {
    await planTx(async (c) => {
      const res = await c.query<{ t: string; owner: string; rls: boolean; forced: boolean }>(
        `SELECT n.nspname || '.' || r.relname AS t, pg_get_userbyid(r.relowner) AS owner,
           r.relrowsecurity AS rls, r.relforcerowsecurity AS forced
         FROM pg_class r JOIN pg_namespace n ON n.oid = r.relnamespace
         WHERE (n.nspname, r.relname) IN (('runtime', 'dev_agent_setting'), ('runtime', 'plan_gate'),
           ('policy', 'pr_approval_setting'), ('policy', 'pr_block_notice')) ORDER BY 1`,
      );
      expect(res.rows).toEqual([
        { t: 'policy.pr_approval_setting', owner: 'policy_owner', rls: true, forced: true },
        { t: 'policy.pr_block_notice', owner: 'policy_owner', rls: true, forced: true },
        { t: 'runtime.dev_agent_setting', owner: 'runtime_owner', rls: true, forced: true },
        { t: 'runtime.plan_gate', owner: 'runtime_owner', rls: true, forced: true },
      ]);
      const pol = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_policies WHERE policyname = 'tenant_isolation'
           AND tablename IN ('dev_agent_setting', 'plan_gate', 'pr_approval_setting', 'pr_block_notice')`,
      );
      expect(pol.rows[0]?.n).toBe(4);
    });
  });

  it('shows each tenant only its own rows and refuses a row for another tenant', async () => {
    await planTx(async (c) => {
      await seedAll(c, A);
      const planB = await seedAll(c, B);
      const reads: [string, string][] = [
        ['runtime_owner', 'runtime.dev_agent_setting'],
        ['runtime_owner', 'runtime.plan_gate'],
        ['policy_owner', 'policy.pr_approval_setting'],
        ['policy_owner', 'policy.pr_block_notice'],
      ];
      for (const [role, table] of reads) {
        const rows = await as(c, role, A, `SELECT user_id FROM ${table}`);
        expect(rows).toEqual([{ user_id: A }]);
      }
      await asRole(c, 'runtime_owner', A);
      await expectDenied(c, SETTING_SQL, [B, AGENT], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, GATE_SQL, [planB, B, SHA], PG_INSUFFICIENT_PRIVILEGE);
      await asRole(c, 'policy_owner', A);
      await expectDenied(c, PR_SETTING_SQL, [B, 'ask', null], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('enforces the plan_gate checks', async () => {
    await planTx(async (c) => {
      const plan = await seedGate(c, A);
      await c.query('DELETE FROM runtime.plan_gate WHERE plan_id = $1', [plan]);
      const insert = `INSERT INTO runtime.plan_gate (plan_id, user_id, commit_sha, remote_base_sha,
        state, clauses, acked_commit) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`;
      const nine = JSON.stringify(Array(9).fill({}));
      const bad: unknown[][] = [
        [SHA.slice(1), null, 'passed', '[]', null],
        [SHA.toUpperCase(), null, 'passed', '[]', null],
        [SHA, SHA256, 'passed', '[]', null],
        [SHA, null, 'passed', '[]', 'xyz'],
        [SHA, null, 'unknown', '[]', null],
        [SHA, null, 'passed', '{}', null],
        [SHA, null, 'passed', nine, null],
      ];
      for (const row of bad) {
        await expectDenied(c, insert, [plan, A, ...row], PG_CHECK_VIOLATION);
      }
      const eight = JSON.stringify(Array(8).fill({}));
      for (const state of ['passed', 'failed', 'needs_ack']) {
        await c.query('SAVEPOINT ok');
        await c.query(insert, [plan, A, SHA, SHA, state, eight, SHA]);
        await c.query('ROLLBACK TO ok');
      }
      await c.query(insert, [plan, A, SHA, null, 'passed', '[]', null]);
      const row = await c.query('SELECT check_files FROM runtime.plan_gate');
      expect(row.rows[0]).toEqual({ check_files: [] });
    });
  });

  it('defaults dev_agent_setting to off and removes a gate with its plan', async () => {
    await planTx(async (c) => {
      const plan = await seedGate(c, A);
      const set = await c.query(`${SETTING_SQL} RETURNING require_gate, force_with_lease`, [
        A,
        AGENT,
      ]);
      expect(set.rows[0]).toEqual({ require_gate: false, force_with_lease: false });
      await c.query('DELETE FROM runtime.plan WHERE id = $1', [plan]);
      const left = await c.query('SELECT 1 FROM runtime.plan_gate');
      expect(left.rows).toEqual([]);
    });
  });

  it.each(READ_ROLES)('lets %s read, and not write, the two runtime tables', async (role) => {
    await planTx(async (c) => {
      const plan = await seedGate(c, A);
      await c.query(SETTING_SQL, [A, AGENT]);
      await asRole(c, role, A);
      for (const table of ['dev_agent_setting', 'plan_gate']) {
        const rows = await c.query(`SELECT user_id FROM runtime.${table}`);
        expect(rows.rows).toEqual([{ user_id: A }]);
      }
      await expectDenied(c, SETTING_SQL, [A, randomUlid()], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, GATE_SQL, [plan, A, SHA], PG_INSUFFICIENT_PRIVILEGE);
      for (const sql of [
        'UPDATE runtime.dev_agent_setting SET require_gate = true',
        'UPDATE runtime.plan_gate SET state = $1',
        'DELETE FROM runtime.dev_agent_setting',
        'DELETE FROM runtime.plan_gate',
      ]) {
        await expectDenied(c, sql, sql.includes('$1') ? ['failed'] : [], PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it('gives the plan worker role no access to the new tables', async () => {
    await planTx(async (c) => {
      await seedAll(c, A);
      await asRole(c, PLAN_ROLE, A);
      for (const t of ['runtime.dev_agent_setting', 'runtime.plan_gate']) {
        await expectDenied(c, `SELECT 1 FROM ${t}`, [], PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it('enforces the pr_approval_setting checks', async () => {
    await planTx(async (c) => {
      await asRole(c, 'policy_owner', A);
      await c.query(PR_SETTING_SQL, [A, 'auto', 'ask']);
      await expectDenied(c, PR_SETTING_SQL, [A, 'ask', 'auto'], PG_CHECK_VIOLATION);
      await asRole(c, 'policy_owner', B);
      await c.query(PR_SETTING_SQL, [B, null, null]);
      for (const [open, merge] of [
        ['always', null],
        [null, 'auto'],
        ['ask', 'always'],
      ]) {
        await expectDenied(c, PR_SETTING_SQL, [B, open, merge], PG_CHECK_VIOLATION);
      }
    });
  });

  it('enforces the pr_block_notice checks', async () => {
    await planTx(async (c) => {
      await asRole(c, 'policy_owner', A);
      for (const role of ['open_pr', 'merge_pr']) {
        await c.query(NOTICE_SQL, [randomUlid(), A, AGENT, role, 'x'.repeat(40)]);
      }
      await expectDenied(c, NOTICE_SQL, [randomUlid(), A, AGENT, 'push', 'r'], PG_CHECK_VIOLATION);
      await expectDenied(
        c,
        NOTICE_SQL,
        [randomUlid(), A, AGENT, 'open_pr', 'x'.repeat(41)],
        PG_CHECK_VIOLATION,
      );
    });
  });

  it('adds approval columns that default to NULL, NULL and false', async () => {
    await planTx(async (c) => {
      const id = randomUlid();
      await as(c, 'policy_owner', A, APPROVAL_SQL, [id, A]);
      const cols = 'pr_stage, pr_ask_once, pr_gate_commit';
      const row = await c.query(`SELECT ${cols} FROM policy.approval WHERE id = $1`, [id]);
      expect(row.rows[0]).toEqual({ pr_stage: null, pr_ask_once: false, pr_gate_commit: null });
      const upd = `UPDATE policy.approval SET pr_stage = $2, pr_gate_commit = $3 WHERE id = $1`;
      for (const [stage, commit] of [
        ['open_pr', SHA],
        ['merge_pr', SHA256],
      ]) {
        await c.query(upd, [id, stage, commit]);
      }
      await expectDenied(c, upd, [id, 'push', SHA], PG_CHECK_VIOLATION);
      for (const commit of [SHA.slice(1), SHA256 + 'b', 'B'.repeat(40)]) {
        await expectDenied(c, upd, [id, 'open_pr', commit], PG_CHECK_VIOLATION);
      }
    });
  });

  it('lets platform_api_reader read the new approval columns and the notices only', async () => {
    await planTx(async (c) => {
      const id = randomUlid();
      await as(c, 'policy_owner', A, APPROVAL_SQL, [id, A]);
      await c.query(NOTICE_SQL, [randomUlid(), A, AGENT, 'merge_pr', 'gate_failed']);
      await as(c, 'policy_owner', A, PR_SETTING_SQL, [A, 'ask', 'ask']);
      await asRole(c, 'platform_api_reader', A);
      const cols = 'pr_stage, pr_ask_once, pr_gate_commit';
      const row = await c.query(`SELECT ${cols} FROM policy.approval WHERE id = $1`, [id]);
      expect(row.rows).toHaveLength(1);
      const notice = await c.query('SELECT role, reason FROM policy.pr_block_notice');
      expect(notice.rows).toEqual([{ role: 'merge_pr', reason: 'gate_failed' }]);
      await expectDenied(
        c,
        'SELECT 1 FROM policy.pr_approval_setting',
        [],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(c, 'DELETE FROM policy.pr_block_notice', [], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('re-applies cleanly, twice', async () => {
    await planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
