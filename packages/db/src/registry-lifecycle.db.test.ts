import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixture, lockMigrationDdl } from './__fixtures__/db.js';
import { migrate } from './migrate.js';

const url = process.env['DATABASE_URL'] ?? '';
const A = fixture('A');
const B = fixture('B');
const toolId = 'lifecycle-test-tool';

async function asRole(client: pg.Client, role: string, userId: string): Promise<void> {
  await client.query('RESET ROLE');
  await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
  await client.query(`SET LOCAL ROLE ${role}`);
}

async function rejects(client: pg.Client, sql: string): Promise<boolean> {
  await client.query('SAVEPOINT s');
  try {
    await client.query(sql);
    await client.query('RELEASE SAVEPOINT s');
    return false;
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT s');
    return true;
  }
}

describe.skipIf(!url)('registry lifecycle (integration)', () => {
  let client: pg.Client;

  beforeAll(async () => {
    await migrate(url);
    client = new pg.Client({ connectionString: url });
    await client.connect();
    await client.query('BEGIN');
    try {
      await lockMigrationDdl(client);
      await client.query(
        "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rls_probe') THEN CREATE ROLE rls_probe NOLOGIN; END IF; END $$",
      );
      await client.query('GRANT USAGE ON SCHEMA registry TO rls_probe');
      await client.query('GRANT SELECT ON registry.agent, registry.handle TO rls_probe');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });

  afterAll(async () => {
    await client.end();
  });

  it('applying migrations twice is a no-op', async () => {
    expect(await migrate(url)).toEqual([]);
  });

  it('enforces definition and tool_version immutability and handle visibility', async () => {
    await client.query('BEGIN');
    try {
      await asRole(client, 'registry_owner', A);
      await client.query(`INSERT INTO registry."user" (id, username) VALUES ($1, 'lifecycle-a')`, [
        A,
      ]);
      await client.query(
        `INSERT INTO registry.agent (id, owner_id, handle) VALUES ($1, $1, 'lc-a')`,
        [A],
      );
      await client.query(
        `INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 1, '{}')`,
        [A],
      );
      await client.query(
        `INSERT INTO registry.handle (handle, agent_id, owner_id, state) VALUES ('lc-a', $1, $1, 'active')`,
        [A],
      );
      expect(await rejects(client, `UPDATE registry.agent_definition SET spec = '{"x":1}'`)).toBe(
        true,
      );
      expect(await rejects(client, 'DELETE FROM registry.agent_definition')).toBe(true);

      await asRole(client, 'tools_owner', A);
      await client.query(
        `INSERT INTO tools.tool (id, owner_id, kind, version) VALUES ($1, $2, 'http', 1)`,
        [toolId, A],
      );
      await client.query(
        `INSERT INTO tools.tool_version (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status)
         VALUES ($1, 1, $2, '{}', '{}', 'pending', 'pending')`,
        [toolId, A],
      );
      expect(await rejects(client, `UPDATE tools.tool_version SET redteam_status = 'passed'`)).toBe(
        false,
      );
      expect(await rejects(client, `UPDATE tools.tool_version SET schema = '{"x":1}'`)).toBe(true);

      await asRole(client, 'rls_probe', B);
      const handles = await client.query("SELECT 1 FROM registry.handle WHERE handle = 'lc-a'");
      expect(handles.rowCount).toBe(1);
      const agents = await client.query('SELECT 1 FROM registry.agent WHERE id = $1', [A]);
      expect(agents.rowCount).toBe(0);
    } finally {
      await client.query('ROLLBACK');
    }
  });
});
