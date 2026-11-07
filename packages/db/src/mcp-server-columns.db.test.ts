import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  PG_UNIQUE_VIOLATION,
  asTenant,
  dbUrl,
  expectDenied,
  inTx,
  randomUlid,
} from './__fixtures__/db.js';

/** check_violation: a CHECK constraint rejected the row. */
const PG_CHECK_VIOLATION = '23514';
const INSERT_SERVER = `INSERT INTO tools.mcp_server (id, owner_id, url, prefix, status)
  VALUES ($1, $2, 'https://mcp.example.test', $3, $4)`;

/** Inserts one server for `owner` as that tenant (RLS checks owner_id against app.user_id). */
async function insertServer(
  c: pg.Client,
  owner: string,
  prefix: string | null,
  status: string | null,
): Promise<void> {
  await asTenant(c, owner);
  await c.query(INSERT_SERVER, [randomUlid(), owner, prefix, status]);
}

describe.skipIf(!dbUrl)('mcp_server connection columns (0114, integration)', () => {
  it('adds nullable prefix, credential_handle and name as text', async () => {
    await inTx(async (c) => {
      const res = await c.query<{ column_name: string; is_nullable: string; data_type: string }>(
        `SELECT column_name, is_nullable, data_type FROM information_schema.columns
         WHERE table_schema = 'tools' AND table_name = 'mcp_server' AND column_name = ANY($1)`,
        [['prefix', 'credential_handle', 'name']],
      );
      expect(res.rows.map((r) => r.column_name).sort()).toEqual([
        'credential_handle',
        'name',
        'prefix',
      ]);
      for (const row of res.rows) {
        expect(row).toMatchObject({ is_nullable: 'YES', data_type: 'text' });
      }
    });
  });

  it('rejects a prefix outside ^[a-z][a-z0-9_]{0,23}$ and accepts one inside it', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      for (const bad of ['Github', '1github', 'a'.repeat(25)]) {
        await expectDenied(c, INSERT_SERVER, [randomUlid(), A, bad, null], PG_CHECK_VIOLATION);
      }
      await insertServer(c, A, 'github_1', null);
      await insertServer(c, A, 'a'.repeat(24), null);
    });
  });

  it('rejects a second active server with the same owner and prefix only', async () => {
    await inTx(async (c) => {
      await insertServer(c, A, 'github', 'active');
      await expectDenied(
        c,
        INSERT_SERVER,
        [randomUlid(), A, 'github', 'active'],
        PG_UNIQUE_VIOLATION,
      );
      await insertServer(c, B, 'github', 'active');
      await insertServer(c, A, 'github', 'revoked');
    });
  });
});
