import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { dbUrl, fixture, randomUlid, reapplyMigrationSql } from './__fixtures__/db.js';
import { PLAN_OWNER_ROLE, asRole, planTx } from './__fixtures__/plan.js';

const FILE = '0209_guard_dev_setting_facts.sql';
const GUARD_ROLE = 'policy_owner';
const U = fixture('GSA');
const OTHER = fixture('GSV');
const CALLER = fixture('GSC');
const GATED = fixture('GSG');
const KEY = 'git.example.org/team/app';
const BRANCH = 'feature/x';

const AGENT_SQL = 'SELECT * FROM policy.dev_agent_gate($1)';
const BRANCH_SQL = 'SELECT required FROM policy.dev_branch_gate($1, $2, $3, false)';
const ANY_SQL = 'SELECT policy.dev_any_gate() AS any';
const STORE_SQL = `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
  VALUES ($1, $2, $3, $4, $5::jsonb)`;
const PLAN_SQL = `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request,
    goal, status, branch, base_ref)
  VALUES ($1, $2, $3, $4, 'app', 'r', 'g', 'open', $5, 'main')`;

/** Seeds one store row of `user` as the store owner; `value` is JSON text. */
async function put(c: pg.Client, user: string, scopeId: string, key: string, value: string) {
  await asRole(c, PLAN_OWNER_ROLE, user);
  await c.query(STORE_SQL, [user, scopeId === '' ? 'user' : 'agent', scopeId, key, value]);
}

/** Seeds an open plan of `agent` for `user` on KEY and BRANCH. */
async function plan(c: pg.Client, user: string, agent: string): Promise<void> {
  await asRole(c, PLAN_OWNER_ROLE, user);
  await c.query(PLAN_SQL, [randomUlid(), user, agent, KEY, BRANCH]);
}

/** policy.dev_agent_gate as the Guard for `user`. */
async function agentGate(c: pg.Client, user: string, agent: string) {
  await asRole(c, GUARD_ROLE, user);
  return (await c.query(AGENT_SQL, [agent])).rows;
}

/** policy.dev_branch_gate's `required` as the Guard for `user`, called by `agent`. */
async function required(c: pg.Client, user: string, agent: string): Promise<unknown[]> {
  await asRole(c, GUARD_ROLE, user);
  return (await c.query<{ required: unknown }>(BRANCH_SQL, [agent, KEY, BRANCH])).rows.map(
    (r) => r.required,
  );
}

/** policy.dev_any_gate as the Guard for `user`. */
async function anyGate(c: pg.Client, user: string): Promise<unknown> {
  await asRole(c, GUARD_ROLE, user);
  return (await c.query<{ any: unknown }>(ANY_SQL)).rows[0]!.any;
}

const OFF = [{ require_gate: false, force_with_lease: false }];

describe.skipIf(!dbUrl)('Guard dev gate facts from the settings store (0209, integration)', () => {
  it('an agent row true requires the gate', async () => {
    await planTx(async (c) => {
      await put(c, U, CALLER, 'require_gate', 'true');
      await put(c, U, CALLER, 'force_with_lease', 'true');
      expect(await agentGate(c, U, CALLER)).toEqual([
        { require_gate: true, force_with_lease: true },
      ]);
      expect(await required(c, U, CALLER)).toEqual([true]);
      expect(await anyGate(c, U)).toBe(true);
    });
  });

  it("an agent row false under a user row true: the agent's own switch wins", async () => {
    await planTx(async (c) => {
      await put(c, U, '', 'require_gate', 'true');
      await put(c, U, CALLER, 'require_gate', 'false');
      expect(await agentGate(c, U, CALLER)).toEqual(OFF);
      expect(await required(c, U, CALLER)).toEqual([false]);
      await put(c, U, GATED, 'require_gate', 'true');
      await plan(c, U, GATED);
      expect(await required(c, U, CALLER)).toEqual([true]);
    });
  });

  it('no agent row under a user row true requires the gate', async () => {
    await planTx(async (c) => {
      await put(c, U, '', 'require_gate', 'true');
      expect(await agentGate(c, U, CALLER)).toEqual([
        { require_gate: true, force_with_lease: false },
      ]);
      expect(await required(c, U, CALLER)).toEqual([true]);
    });
  });

  it('dev_any_gate sees a user-level true alone and one agent row alone', async () => {
    await planTx(async (c) => {
      expect(await anyGate(c, U)).toBe(false);
      await put(c, U, '', 'require_gate', 'true');
      expect(await anyGate(c, U)).toBe(true);
    });
    await planTx(async (c) => {
      await put(c, U, GATED, 'require_gate', 'true');
      expect(await anyGate(c, U)).toBe(true);
    });
  });

  it("another user's rows are never seen", async () => {
    await planTx(async (c) => {
      await put(c, OTHER, '', 'require_gate', 'true');
      await put(c, OTHER, GATED, 'require_gate', 'true');
      await put(c, OTHER, GATED, 'force_with_lease', 'true');
      await plan(c, OTHER, GATED);
      expect(await agentGate(c, U, GATED)).toEqual(OFF);
      expect(await required(c, U, GATED)).toEqual([false]);
      expect(await anyGate(c, U)).toBe(false);
    });
  });

  it('a non-boolean stored value reads false', async () => {
    await planTx(async (c) => {
      await put(c, U, '', 'require_gate', '"true"');
      await put(c, U, CALLER, 'force_with_lease', '1');
      await put(c, U, GATED, 'require_gate', '{"on": true}');
      await plan(c, U, GATED);
      expect(await agentGate(c, U, CALLER)).toEqual(OFF);
      expect(await agentGate(c, U, GATED)).toEqual(OFF);
      expect(await required(c, U, CALLER)).toEqual([false]);
      expect(await anyGate(c, U)).toBe(false);
    });
  });

  it('a bad agent row over a user row true: the user row requires the gate', async () => {
    await planTx(async (c) => {
      await put(c, U, '', 'require_gate', 'true');
      await put(c, U, CALLER, 'require_gate', '"yes"');
      expect(await agentGate(c, U, CALLER)).toEqual([
        { require_gate: true, force_with_lease: false },
      ]);
      expect(await required(c, U, CALLER)).toEqual([true]);
      expect(await anyGate(c, U)).toBe(true);
    });
  });

  it('an agent text that is not a ULID: no agent setting, the branch reads the user row', async () => {
    await planTx(async (c) => {
      await put(c, U, '', 'require_gate', 'true');
      expect(await agentGate(c, U, 'not-a-ulid')).toEqual(OFF);
      expect(await required(c, U, 'not-a-ulid')).toEqual([true]);
    });
  });

  it('re-applies cleanly twice on top of an already migrated database', async () => {
    await planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      await put(c, U, CALLER, 'require_gate', 'true');
      expect(await required(c, U, CALLER)).toEqual([true]);
    });
  });
});
