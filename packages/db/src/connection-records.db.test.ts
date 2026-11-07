import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  asTenant,
  dbUrl,
  expectDenied,
  inTx,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const MIGRATION_FILE = '0116_connection_records.sql';
const PG_CHECK_VIOLATION = '23514';
const PG_INSUFFICIENT_PRIVILEGE = '42501';
const INSERT_CONNECTION = `INSERT INTO tools.oauth_connection
  (id, user_id, provider, scopes, vault_ref, status, name, auth_kind, host, mcp_server_id)
  VALUES ($1, $2, 'github', ARRAY['repo'], 'vault://x', $3, 'My GitHub', 'oauth', 'api.github.com', 'srv1')`;

/** Runs as tool_registry_service for `user` (RLS reads app.user_id). */
async function asRegistry(c: import('pg').Client, user: string): Promise<void> {
  await asTenant(c, user);
  await c.query('SET LOCAL ROLE tool_registry_service');
}

describe.skipIf(!dbUrl)('oauth_connection connection records (0116, integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('adds nullable name, auth_kind, host, mcp_server_id and a defaulted created_at', async () => {
    await inTx(async (c) => {
      const res = await c.query<{
        column_name: string;
        is_nullable: string;
        data_type: string;
        column_default: string | null;
      }>(
        `SELECT column_name, is_nullable, data_type, column_default FROM information_schema.columns
         WHERE table_schema = 'tools' AND table_name = 'oauth_connection' AND column_name = ANY($1)`,
        [['name', 'auth_kind', 'host', 'mcp_server_id', 'created_at']],
      );
      const byName = new Map(res.rows.map((r) => [r.column_name, r]));
      expect([...byName.keys()].sort()).toEqual([
        'auth_kind',
        'created_at',
        'host',
        'mcp_server_id',
        'name',
      ]);
      for (const col of ['name', 'auth_kind', 'host', 'mcp_server_id']) {
        expect(byName.get(col)).toMatchObject({ is_nullable: 'YES', data_type: 'text' });
      }
      expect(byName.get('created_at')).toMatchObject({
        is_nullable: 'NO',
        data_type: 'timestamp with time zone',
      });
      expect(byName.get('created_at')?.column_default).toContain('now()');
    });
  });

  it('accepts active, revoked and needs_reconnect and rejects any other status', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      for (const ok of ['active', 'revoked', 'needs_reconnect']) {
        await c.query(INSERT_CONNECTION, [randomUlid(), A, ok]);
      }
      await expectDenied(c, INSERT_CONNECTION, [randomUlid(), A, 'expired'], PG_CHECK_VIOLATION);
    });
  });

  it('lets tool_registry_service insert and update, but not delete, under tenant RLS', async () => {
    await inTx(async (c) => {
      const id = randomUlid();
      await asRegistry(c, A);
      await c.query(INSERT_CONNECTION, [id, A, 'active']);
      const upd = await c.query(
        "UPDATE tools.oauth_connection SET status = 'needs_reconnect' WHERE id = $1",
        [id],
      );
      expect(upd.rowCount).toBe(1);
      await expectDenied(
        c,
        'DELETE FROM tools.oauth_connection WHERE id = $1',
        [id],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        INSERT_CONNECTION,
        [randomUlid(), B, 'active'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });
});
