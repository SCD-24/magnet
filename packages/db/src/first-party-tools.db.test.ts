import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { A, B, asTenant, dbUrl, expectDenied, randomUlid } from './__fixtures__/db.js';
import { migrate } from './migrate.js';

const RLS_VIOLATION = '42501';
const SYSTEM_USER = '00000000000000000000000000';
// Replayed red-team result UPDATE (markRedteam in tools-admin.ts, removed in a6d37902). No service
// runs it now; it stays to prove RLS still limits red-team writes on global tool versions to the system user.
const REDTEAM_SQL = `UPDATE tools.tool_version SET redteam_status = $3,
  status = CASE
    WHEN $4::boolean AND status = 'pending_approval'
      AND (SELECT kind FROM tools.tool WHERE id = tool_id) IS DISTINCT FROM 'mcp' THEN 'approved'
    WHEN NOT $4::boolean AND status = 'approved' THEN 'pending_approval'
    ELSE status END
  WHERE tool_id = $1 AND version = $2 AND user_id::text IS NOT DISTINCT FROM $5::text`;

describe.skipIf(!dbUrl)('first-party tools migration 0056 (integration)', () => {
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

  it('seeds the fourteen global tools with their approved version 1', async () => {
    const tools = await c.query<{
      id: string;
      owner_id: string | null;
      kind: string;
      name: string;
    }>(
      "SELECT id, owner_id, kind, name FROM tools.tool WHERE id IN ('web_fetch','web_search','files','computer','routines','skills','secrets','rooms','plan','memory','resolve_link','linkedin_jobs','ask_user','work_item') ORDER BY id",
    );
    expect(tools.rows.map((r) => r.id)).toEqual([
      'ask_user',
      'computer',
      'files',
      'linkedin_jobs',
      'memory',
      'plan',
      'resolve_link',
      'rooms',
      'routines',
      'secrets',
      'skills',
      'web_fetch',
      'web_search',
      'work_item',
    ]);
    for (const r of tools.rows) {
      expect(r.owner_id).toBeNull();
      expect(r.kind).toBe('builtin');
    }
    for (const seed of FIRST_PARTY_TOOL_SEEDS) {
      const v = await c.query<{
        user_id: string | null;
        schema: unknown;
        risk_classes: unknown;
        description: string;
        status: string;
        lint_status: string;
        redteam_status: string;
      }>(
        `SELECT v.user_id, v.schema, v.risk_classes, v.description, v.status, v.lint_status,
                v.redteam_status, t.name
           FROM tools.tool_version v JOIN tools.tool t ON t.id = v.tool_id
          WHERE v.tool_id = $1 AND v.version = 1`,
        [seed.id],
      );
      expect(v.rows).toHaveLength(1);
      const row = v.rows[0]!;
      expect(row.user_id).toBeNull();
      expect(row.schema).toEqual(seed.schema);
      expect(row.risk_classes).toEqual(seed.riskClasses);
      expect(row.description).toBe(seed.description);
      expect(row.status).toBe('approved');
      expect(row.lint_status).toBe('passed');
      expect(row.redteam_status).toBe('passed');
      expect((row as unknown as { name: string }).name).toBe(seed.name);
    }
  });
  const GRANT_POLICY_COUNT_SQL =
    "SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'policy' AND tablename = 'grant'";
  const GRANT_INDEX_COUNT_SQL =
    "SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = 'policy' AND tablename = 'grant'";
  const CATALOGUE_POLICY_COUNT_SQL = `SELECT schemaname, tablename, count(*)::int AS n FROM pg_policies
    WHERE (schemaname, tablename) IN (('tools','tool'), ('tools','tool_version'), ('policy','policy_rule'))
    GROUP BY 1, 2 ORDER BY 1, 2`;
  const CATALOGUE_INDEX_COUNT_SQL = `SELECT schemaname, tablename, count(*)::int AS n FROM pg_indexes
    WHERE (schemaname, tablename) IN (('tools','tool'), ('tools','tool_version'), ('policy','policy_rule'))
    GROUP BY 1, 2 ORDER BY 1, 2`;

  it('seeds exactly the ids in FIRST_PARTY_TOOL_SEEDS, computer, routines and skills included', () => {
    expect(FIRST_PARTY_TOOL_SEEDS.map((s) => s.id)).toContain('computer');
    expect(FIRST_PARTY_TOOL_SEEDS.map((s) => s.id)).toContain('routines');
    expect(FIRST_PARTY_TOOL_SEEDS).toHaveLength(14);
  });

  it('applying migrations again changes nothing', async () => {
    const before = await c.query('SELECT count(*) FROM tools.tool_version WHERE user_id IS NULL');
    const policiesBefore = await c.query(GRANT_POLICY_COUNT_SQL);
    const indexesBefore = await c.query(GRANT_INDEX_COUNT_SQL);
    const catPoliciesBefore = await c.query(CATALOGUE_POLICY_COUNT_SQL);
    const catIndexesBefore = await c.query(CATALOGUE_INDEX_COUNT_SQL);
    expect(catPoliciesBefore.rows).toHaveLength(3);
    expect(await migrate(dbUrl)).toEqual([]);
    const after = await c.query('SELECT count(*) FROM tools.tool_version WHERE user_id IS NULL');
    expect(after.rows[0]).toEqual(before.rows[0]);
    expect((await c.query(GRANT_POLICY_COUNT_SQL)).rows).toEqual(policiesBefore.rows);
    expect((await c.query(GRANT_INDEX_COUNT_SQL)).rows).toEqual(indexesBefore.rows);
    expect((await c.query(CATALOGUE_POLICY_COUNT_SQL)).rows).toEqual(catPoliciesBefore.rows);
    expect((await c.query(CATALOGUE_INDEX_COUNT_SQL)).rows).toEqual(catIndexesBefore.rows);
  });

  it('lets every tenant read the global tools', async () => {
    await c.query('BEGIN');
    try {
      await asRole('tool_registry_service', B);
      const r = await c.query(
        "SELECT id FROM tools.tool WHERE id IN ('web_fetch','web_search','files','computer','routines','skills','secrets','rooms','plan','memory','resolve_link','linkedin_jobs','ask_user','work_item')",
      );
      expect(r.rows).toHaveLength(14);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('rejects a tenant creating a global (NULL owner) tool or tool version', async () => {
    await c.query('BEGIN');
    try {
      await asRole('tool_registry_service', A);
      await expectDenied(
        c,
        "INSERT INTO tools.tool (id, owner_id, kind, name) VALUES ('rogue-global', NULL, 'http', 'rogue')",
        [],
        RLS_VIOLATION,
      );
      await expectDenied(
        c,
        "INSERT INTO tools.tool (id, owner_id, kind, name) VALUES ('rogue-other', $1, 'http', 'rogue')",
        [B],
        RLS_VIOLATION,
      );
      await expectDenied(
        c,
        `INSERT INTO tools.tool_version (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status)
         VALUES ('web_fetch', 2, NULL, '{}', '{}', 'passed', 'passed')`,
        [],
        RLS_VIOLATION,
      );
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('still lets a tenant create its own tool and version', async () => {
    await c.query('BEGIN');
    try {
      await asRole('tool_registry_service', A);
      const id = `own-${randomUlid()}`;
      await c.query(
        "INSERT INTO tools.tool (id, owner_id, kind, name) VALUES ($1, $2, 'http', 'own')",
        [id, A],
      );
      await c.query(
        `INSERT INTO tools.tool_version (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status)
         VALUES ($1, 1, $2, '{}', '{}', 'pending', 'pending')`,
        [id, A],
      );
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('does not let a tenant update a global tool or tool version', async () => {
    await c.query('BEGIN');
    try {
      await asRole('tool_registry_service', B);
      for (const set of [
        "status = 'revoked'",
        "lint_status = 'failed'",
        "redteam_status = 'failed'",
      ]) {
        const r = await c.query(`UPDATE tools.tool_version SET ${set} WHERE tool_id = 'web_fetch'`);
        expect(r.rowCount).toBe(0);
      }
      const t = await c.query("UPDATE tools.tool SET name = 'hijacked' WHERE id = 'web_fetch'");
      expect(t.rowCount).toBe(0);
      await asRole('tool_registry_service', A);
      const v = await c.query<{ status: string }>(
        "SELECT status FROM tools.tool_version WHERE tool_id = 'web_fetch' AND version = 1",
      );
      expect(v.rows).toEqual([{ status: 'approved' }]);
      const n = await c.query<{ name: string }>(
        "SELECT name FROM tools.tool WHERE id = 'web_fetch'",
      );
      expect(n.rows).toEqual([{ name: 'web' }]);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('does not let a tenant delete a global tool or tool version', async () => {
    await c.query('BEGIN');
    try {
      await asRole('tools_owner', B);
      const v = await c.query("DELETE FROM tools.tool_version WHERE tool_id = 'web_fetch'");
      expect(v.rowCount).toBe(0);
      const t = await c.query("DELETE FROM tools.tool WHERE id = 'web_fetch'");
      expect(t.rowCount).toBe(0);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('lets a tenant update its own tool version and not another tenant’s', async () => {
    await c.query('BEGIN');
    try {
      const id = `own-${randomUlid()}`;
      await asRole('tool_registry_service', A);
      await c.query(
        "INSERT INTO tools.tool (id, owner_id, kind, name) VALUES ($1, $2, 'http', 'own')",
        [id, A],
      );
      await c.query(
        `INSERT INTO tools.tool_version (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status)
         VALUES ($1, 1, $2, '{}', '{}', 'pending', 'pending')`,
        [id, A],
      );
      const own = await c.query(
        "UPDATE tools.tool_version SET redteam_status = 'passed' WHERE tool_id = $1",
        [id],
      );
      expect(own.rowCount).toBe(1);
      const ownTool = await c.query('UPDATE tools.tool SET name = $2 WHERE id = $1', [
        id,
        'renamed',
      ]);
      expect(ownTool.rowCount).toBe(1);
      await asRole('tool_registry_service', B);
      const other = await c.query(
        "UPDATE tools.tool_version SET redteam_status = 'failed' WHERE tool_id = $1",
        [id],
      );
      expect(other.rowCount).toBe(0);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('lets only the system user record a red-team result on a global tool version', async () => {
    const params = ['web_fetch', 1, 'failed', false, null];
    for (const [user, rows] of [
      [SYSTEM_USER, 1],
      [B, 0],
    ] as const) {
      await c.query('BEGIN');
      try {
        await asRole('tool_registry_service', user);
        const res = await c.query(REDTEAM_SQL, params);
        expect(res.rowCount).toBe(rows);
      } finally {
        await c.query('ROLLBACK');
      }
    }
  });
});
