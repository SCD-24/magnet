import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  inTx,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const MIGRATION_FILE = '0120_mcp_tool_pause.sql';
const DUE_FN = 'tools.list_mcp_servers_due(timestamptz, integer)';
const CHECK_VIOLATION = '23514';
const LONG_AGO = '2000-01-01T00:00:00Z';
const CUTOFF = '2030-01-01T00:00:00Z';
const SERVER_SQL = `INSERT INTO tools.mcp_server
  (id, owner_id, url, status, listed_id, last_refreshed_at)
  VALUES ($1, $2, 'https://mcp.example.test/' || $1, $3, $4, $5)`;

describe.skipIf(!dbUrl)('mcp tool pause and refresh sweep (0120, integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('accepts paused on tool_version.status and still rejects unknown values', async () => {
    await inTx(async (c) => {
      const tool = `pause_tool_${A}`;
      await asTenant(c, A);
      await c.query(`INSERT INTO tools.tool (id, owner_id, kind) VALUES ($1, $2, 'mcp')`, [
        tool,
        A,
      ]);
      const insert = (version: number, status: string): Promise<unknown> =>
        c.query(
          `INSERT INTO tools.tool_version
             (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status, status)
           VALUES ($1, $2, $4, '{}', '[]', 'passed', 'passed', $3)`,
          [tool, version, status, A],
        );
      for (const [version, status] of [
        [1, 'approved'],
        [2, 'pending_approval'],
        [3, 'revoked'],
        [4, 'paused'],
      ] as const) {
        await insert(version, status);
      }
      await expectDenied(
        c,
        `INSERT INTO tools.tool_version
         (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status, status)
         VALUES ($1, 5, $2, '{}', '[]', 'passed', 'passed', 'bogus')`,
        [tool, A],
        CHECK_VIOLATION,
      );
    });
  });

  it('adds a nullable last_refreshed_at timestamptz to tools.mcp_server', async () => {
    await inTx(async (c) => {
      const res = await c.query(
        `SELECT is_nullable, data_type FROM information_schema.columns
         WHERE table_schema = 'tools' AND table_name = 'mcp_server' AND column_name = 'last_refreshed_at'`,
      );
      expect(res.rows).toEqual([{ is_nullable: 'YES', data_type: 'timestamp with time zone' }]);
    });
  });

  it('makes list_mcp_servers_due a tools_owner definer executable only by the registry role', async () => {
    await inTx(async (c) => {
      const fn = await c.query<{ prosecdef: boolean; owner: string }>(
        `SELECT p.prosecdef, pg_get_userbyid(p.proowner) AS owner
         FROM pg_proc p WHERE p.oid = '${DUE_FN}'::regprocedure`,
      );
      expect(fn.rows).toEqual([{ prosecdef: true, owner: 'tools_owner' }]);
      const grants = await c.query<{ role: string; allowed: boolean }>(
        `SELECT r AS role, has_function_privilege(r, '${DUE_FN}', 'EXECUTE') AS allowed
         FROM unnest(ARRAY['tool_registry_service', 'tools_owner', 'policy_owner',
           'platform_api_reader', 'public']) AS r ORDER BY r`,
      );
      expect(grants.rows).toEqual([
        { role: 'platform_api_reader', allowed: false },
        { role: 'policy_owner', allowed: false },
        { role: 'public', allowed: false },
        { role: 'tool_registry_service', allowed: true },
        { role: 'tools_owner', allowed: true },
      ]);
    });
  });

  it('returns only active, non-listed servers that are due, across tenants', async () => {
    await inTx(async (c) => {
      const id = (n: string): string => `due_${A}_${n}`;
      await asTenant(c, A);
      await c.query(SERVER_SQL, [id('never'), A, 'active', null, null]);
      await c.query(SERVER_SQL, [id('old'), A, 'active', null, LONG_AGO]);
      await c.query(SERVER_SQL, [id('listed'), A, 'active', 'github', null]);
      await c.query(SERVER_SQL, [id('revoked'), A, 'revoked', null, null]);
      await c.query(SERVER_SQL, [id('fresh'), A, 'active', null, '2031-01-01T00:00:00Z']);
      await asTenant(c, B);
      await c.query(SERVER_SQL, [id('other'), B, 'active', null, LONG_AGO]);

      await asTenant(c, 'someone-else');
      await c.query('SET LOCAL ROLE tool_registry_service');
      const res = await c.query<{ id: string; owner_id: string }>(
        `SELECT id, owner_id FROM tools.list_mcp_servers_due($1, 100) WHERE id LIKE $2 ORDER BY id`,
        [CUTOFF, `due_${A}_%`],
      );
      expect(res.rows.map((r) => r.id)).toEqual([id('never'), id('old'), id('other')]);
      expect(res.rows.find((r) => r.id === id('other'))?.owner_id).toBe(B);

      const limited = await c.query(`SELECT id FROM tools.list_mcp_servers_due($1, 1)`, [CUTOFF]);
      expect(limited.rows).toHaveLength(1);

      await c.query('RESET ROLE');
    });
  });

  it('does not widen the registry role: direct reads stay tenant scoped and the function is denied to others', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(SERVER_SQL, [`scoped_${A}`, A, 'active', null, null]);
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE tool_registry_service');
      const direct = await c.query(`SELECT id FROM tools.mcp_server WHERE id = $1`, [
        `scoped_${A}`,
      ]);
      expect(direct.rows).toEqual([]);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE policy_owner');
      await expectDenied(
        c,
        `SELECT * FROM tools.list_mcp_servers_due($1, 1)`,
        [CUTOFF],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await c.query('RESET ROLE');
    });
  });
});
