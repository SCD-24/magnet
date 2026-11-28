import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { PG_INSUFFICIENT_PRIVILEGE, dbUrl, expectDenied, inTx } from './__fixtures__/db.js';

const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';
const INSERT_LEASE = "INSERT INTO runtime.instance_lease (status) VALUES ('none')";
const READ_LEASE = 'SELECT status FROM runtime.instance_lease';

/** Comment on one column of runtime.instance_lease, or null when none is set. */
async function columnComment(c: pg.Client, column: string): Promise<string | null> {
  const { rows } = await c.query<{ comment: string | null }>(
    `SELECT pg_catalog.col_description(a.attrelid, a.attnum) AS comment
       FROM pg_attribute a
      WHERE a.attrelid = 'runtime.instance_lease'::regclass AND a.attname = $1`,
    [column],
  );
  return rows[0]?.comment ?? null;
}

describe.skipIf(!dbUrl)('instance lease table (0249) (integration)', () => {
  it('holds one row only: a second row or a non-true singleton is refused', async () => {
    await inTx(async (c) => {
      await c.query(INSERT_LEASE);
      await expectDenied(c, INSERT_LEASE, [], UNIQUE_VIOLATION);
      await expectDenied(
        c,
        "INSERT INTO runtime.instance_lease (singleton, status) VALUES (false, 'none')",
        [],
        CHECK_VIOLATION,
      );
    });
  });

  it('accepts the four statuses and rejects any other value', async () => {
    await inTx(async (c) => {
      await c.query(INSERT_LEASE);
      for (const status of ['active', 'revoked', 'invalid', 'none']) {
        await c.query('UPDATE runtime.instance_lease SET status = $1', [status]);
      }
      await expectDenied(
        c,
        "UPDATE runtime.instance_lease SET status = 'expired'",
        [],
        CHECK_VIOLATION,
      );
    });
  });

  it('lets platform_api_license read and write the row', async () => {
    await inTx(async (c) => {
      await c.query('SET LOCAL ROLE platform_api_license');
      await c.query(INSERT_LEASE);
      await c.query("UPDATE runtime.instance_lease SET status = 'active', max_accounts = 3");
      const { rows } = await c.query<{ status: string; max_accounts: number }>(
        'SELECT status, max_accounts FROM runtime.instance_lease',
      );
      expect(rows).toEqual([{ status: 'active', max_accounts: 3 }]);
    });
  });

  it('gives every other role no read or write access, the registry owner included', async () => {
    await inTx(async (c) => {
      await c.query(INSERT_LEASE);
      for (const role of ['platform_api_reader', 'registry_owner', 'registry_service']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(c, READ_LEASE, [], PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(c, INSERT_LEASE, [], PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(
          c,
          "UPDATE runtime.instance_lease SET status = 'active'",
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await c.query('RESET ROLE');
      }
    });
  });

  it('documents the display-cache rule on the table, response_jws and max_accounts', async () => {
    await inTx(async (c) => {
      const { rows } = await c.query<{ comment: string | null }>(
        "SELECT pg_catalog.obj_description('runtime.instance_lease'::regclass, 'pg_class') AS comment",
      );
      expect(rows[0]?.comment).toMatch(/only source of truth/);
      expect(rows[0]?.comment).toMatch(/display cache/);

      const jws = await columnComment(c, 'response_jws');
      expect(jws).toMatch(/only source of truth/);
      expect(jws).toMatch(/display-cache rule/i);
      expect(jws).toMatch(/never drive the account cap/);

      const cap = await columnComment(c, 'max_accounts');
      expect(cap).toMatch(/display cache/i);
      expect(cap).toMatch(/Never the account cap/);
    });
  });
});
