import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  B,
  asTenant,
  dbUrl,
  expectDenied,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  randomUlid,
  lockMigrationDdl,
} from './__fixtures__/db.js';
import { migrate } from './migrate.js';

const RLS_VIOLATION = '42501';
const GRANT_SQL = `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id)
  VALUES ($1, $2, 'allow', $3)`;
const DEFAULT_RULE_SQL = `INSERT INTO policy.policy_rule
  (id, user_id, scope, scope_ref, conditions, mode, always_ask)
  VALUES ($1, $2, 'agent', $3, '{"tool_ref":"files@*:delete"}'::jsonb, 'ask', true)`;
const RULE_SQL = `INSERT INTO policy.policy_rule
  (id, user_id, scope, scope_ref, conditions, mode, always_ask)
  VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`;
const DELETE_TOOL_REF = '{"tool_ref":"files@*:delete"}';
const ROUTINES_DELETE_REF = '{"tool_ref":"routines@*:delete"}';

describe.skipIf(!dbUrl)('first-party default files.delete rule (integration)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  async function asRole(role: string, user: string): Promise<void> {
    await c.query('RESET ROLE');
    await asTenant(c, user);
    await c.query(`SET LOCAL ROLE ${role}`);
  }

  it('has RESTRICTIVE update and delete policies on both catalogue tables', async () => {
    const res = await c.query<{ tablename: string; cmd: string; permissive: string }>(
      `SELECT tablename, cmd, permissive FROM pg_policies
        WHERE schemaname = 'tools' AND tablename IN ('tool', 'tool_version')
          AND policyname IN ('tenant_update', 'tenant_delete')
        ORDER BY tablename, cmd`,
    );
    expect(res.rows).toEqual([
      { tablename: 'tool', cmd: 'DELETE', permissive: 'RESTRICTIVE' },
      { tablename: 'tool', cmd: 'UPDATE', permissive: 'RESTRICTIVE' },
      { tablename: 'tool_version', cmd: 'DELETE', permissive: 'RESTRICTIVE' },
      { tablename: 'tool_version', cmd: 'UPDATE', permissive: 'RESTRICTIVE' },
    ]);
  });

  it('lets the registry insert one default files.delete rule per agent', async () => {
    await c.query('BEGIN');
    try {
      const agent = randomUlid();
      await asRole('registry_service', A);
      await c.query(DEFAULT_RULE_SQL, [randomUlid(), A, agent]);
      await expectDenied(c, DEFAULT_RULE_SQL, [randomUlid(), A, agent], PG_UNIQUE_VIOLATION);
      const again = await c.query(`${DEFAULT_RULE_SQL} ON CONFLICT DO NOTHING`, [
        randomUlid(),
        A,
        agent,
      ]);
      expect(again.rowCount).toBe(0);
      await c.query(DEFAULT_RULE_SQL, [randomUlid(), A, randomUlid()]);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('refuses a registry rule for the first-party computer tool, and takes its grant', async () => {
    await c.query('BEGIN');
    try {
      const agent = randomUlid();
      await asRole('registry_service', A);
      await c.query(GRANT_SQL, [agent, 'computer', A]);
      await expectDenied(
        c,
        RULE_SQL,
        [randomUlid(), A, 'agent', agent, '{"tool_ref":"computer@*:exec"}', 'ask', true],
        RLS_VIOLATION,
      );
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('takes a routines grant and its default delete rule, but no other routines rule', async () => {
    await c.query('BEGIN');
    try {
      const agent = randomUlid();
      await asRole('registry_service', A);
      await c.query(GRANT_SQL, [agent, 'routines', A]);
      await c.query(RULE_SQL, [randomUlid(), A, 'agent', agent, ROUTINES_DELETE_REF, 'ask', true]);
      await expectDenied(
        c,
        RULE_SQL,
        [randomUlid(), A, 'agent', agent, '{"tool_ref":"routines@*:create"}', 'ask', true],
        RLS_VIOLATION,
      );
      await expectDenied(
        c,
        RULE_SQL,
        [randomUlid(), A, 'agent', agent, ROUTINES_DELETE_REF, 'allow', true],
        RLS_VIOLATION,
      );
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('keeps one default routines.delete rule per agent', async () => {
    await c.query('BEGIN');
    try {
      const agent = randomUlid();
      await asRole('registry_service', A);
      const params = (): unknown[] => [
        randomUlid(),
        A,
        'agent',
        agent,
        ROUTINES_DELETE_REF,
        'ask',
        true,
      ];
      await c.query(RULE_SQL, params());
      await expectDenied(c, RULE_SQL, params(), PG_UNIQUE_VIOLATION);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('refuses any registry rule that is not the default files.delete rule', async () => {
    await c.query('BEGIN');
    try {
      const agent = randomUlid();
      await asRole('registry_service', A);
      const cases: unknown[][] = [
        [randomUlid(), A, 'agent', agent, DELETE_TOOL_REF, 'allow', true],
        [randomUlid(), A, 'agent', agent, DELETE_TOOL_REF, 'ask', false],
        [randomUlid(), A, 'agent', agent, '{"tool_ref":"files@*:write"}', 'ask', true],
        [randomUlid(), A, 'user', agent, DELETE_TOOL_REF, 'ask', true],
        [randomUlid(), A, 'agent', null, DELETE_TOOL_REF, 'ask', true],
        [randomUlid(), B, 'agent', agent, DELETE_TOOL_REF, 'ask', true],
      ];
      for (const args of cases) await expectDenied(c, RULE_SQL, args, RLS_VIOLATION);
      await expectDenied(
        c,
        `INSERT INTO policy.policy_rule
          (id, user_id, scope, scope_ref, conditions, mode, always_ask, expires_at)
         VALUES ($1, $2, 'agent', $3, '${DELETE_TOOL_REF}'::jsonb, 'ask', true, now())`,
        [randomUlid(), A, agent],
        RLS_VIOLATION,
      );
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('lets the registry delete only the default rule and never update rules', async () => {
    await c.query('BEGIN');
    try {
      const agent = randomUlid();
      const custom = randomUlid();
      await asRole('policy_owner', A);
      await c.query(RULE_SQL, [
        custom,
        A,
        'agent',
        agent,
        '{"tool_ref":"web_fetch@*:fetch"}',
        'allow',
        false,
      ]);
      await c.query(DEFAULT_RULE_SQL, [randomUlid(), A, agent]);
      await asRole('registry_service', A);
      const keep = await c.query('DELETE FROM policy.policy_rule WHERE id = $1', [custom]);
      expect(keep.rowCount).toBe(0);
      const left = await c.query('SELECT 1 FROM policy.policy_rule WHERE id = $1', [custom]);
      expect(left.rows).toHaveLength(1);
      await asTenant(c, B);
      const foreign = await c.query('DELETE FROM policy.policy_rule WHERE scope_ref = $1', [agent]);
      expect(foreign.rowCount).toBe(0);
      await asTenant(c, A);
      const del = await c.query('DELETE FROM policy.policy_rule WHERE scope_ref = $1', [agent]);
      expect(del.rowCount).toBe(1);
      await expectDenied(
        c,
        "UPDATE policy.policy_rule SET mode = 'allow' WHERE user_id = $1",
        [A],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('purges the default rule and grants of an archived agent, and only those', async () => {
    await c.query('BEGIN');
    try {
      await lockMigrationDdl(c);
      const agent = randomUlid();
      const sibling = randomUlid();
      const approvalRule = randomUlid();
      await c.query('RESET ROLE');
      await asTenant(c, A);
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [A, `fp-${A}`]);
      await c.query(
        "INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'archived')",
        [agent, A],
      );
      await asRole('policy_owner', A);
      await c.query(GRANT_SQL, [agent, 'files', A]);
      await c.query(GRANT_SQL, [agent, 'computer', A]);
      await c.query(GRANT_SQL, [agent, 'custom-tool', A]);
      await c.query(GRANT_SQL, [agent, 'routines', A]);
      await c.query(DEFAULT_RULE_SQL, [randomUlid(), A, agent]);
      await c.query(RULE_SQL, [randomUlid(), A, 'agent', agent, ROUTINES_DELETE_REF, 'ask', true]);
      await c.query(DEFAULT_RULE_SQL, [randomUlid(), A, sibling]);
      await c.query(
        `INSERT INTO policy.policy_rule
           (id, user_id, scope, scope_ref, conditions, mode, always_ask, created_from_approval_id)
         VALUES ($1, $2, 'agent', $3, $4::jsonb, 'allow', false, $5)`,
        [approvalRule, A, agent, DELETE_TOOL_REF, randomUlid()],
      );
      await asRole('registry_service', A);
      const out = await c.query<{ outcome: string }>(
        'SELECT registry.purge_agent($1, $2) AS outcome',
        [agent, randomUlid()],
      );
      expect(out.rows[0]?.outcome).toBe('deleted');
      await asRole('policy_owner', A);
      const rules = await c.query<{ id: string; scope_ref: string }>(
        'SELECT id, scope_ref FROM policy.policy_rule WHERE user_id = $1 ORDER BY scope_ref',
        [A],
      );
      expect(rules.rows.map((r) => r.scope_ref).sort()).toEqual([agent, sibling].sort());
      expect(rules.rows.some((r) => r.id === approvalRule)).toBe(true);
      const grants = await c.query('SELECT 1 FROM policy."grant" WHERE agent_id = $1', [agent]);
      expect(grants.rows).toHaveLength(0);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('does not let the registry update grants', async () => {
    await c.query('BEGIN');
    try {
      await asRole('registry_service', A);
      await expectDenied(
        c,
        `UPDATE policy."grant" SET mode = 'deny' WHERE user_id = $1`,
        [A],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    } finally {
      await c.query('ROLLBACK');
    }
  });
});
