import { describe, expect, it } from 'vitest';
import { sql } from './memory-admin.fixtures.js';
import { migrate } from './migrate.js';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const ITEM_SQL = `INSERT INTO memory.memory_item
  (id, scope, agent_id, trust, source, content, user_id, kind, confidence, updated_at)
  VALUES ($1, 'private', $2, 'trusted', 'user', 'x', $3, 'fact', 1, now())`;

describe.skipIf(!dbUrl)('0047_memory_admin (integration)', () => {
  it('re-applies as a no-op and defaults version and created_at', async () => {
    await migrate(dbUrl);
    expect(await migrate(dbUrl)).toEqual([]);
    await inTx(async (c) => {
      await reapplyMigrationSql(c, sql());
      await reapplyMigrationSql(c, sql());
      await asTenant(c, A);
      await c.query(ITEM_SQL, [fixture('1'), fixture('2'), A]);
      const res = await c.query<{ version: number; created_at: Date | null }>(
        'SELECT version, created_at FROM memory.memory_item WHERE id = $1',
        [fixture('1')],
      );
      expect(res.rows[0]?.version).toBe(1);
      expect(res.rows[0]?.created_at).not.toBeNull();
    });
  });

  it('lets memory_engine_writer write its own tenant rows only', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE memory_engine_writer');
      await c.query(ITEM_SQL, [fixture('1'), fixture('2'), A]);
      expect(
        (await c.query("UPDATE memory.memory_item SET content = 'y' WHERE id = $1", [fixture('1')]))
          .rowCount,
      ).toBe(1);
      // A direct INSERT carrying A's user_id under B's app.user_id fails the WITH CHECK.
      await asTenant(c, B);
      await expectDenied(c, ITEM_SQL, [fixture('3'), fixture('2'), A], PG_INSUFFICIENT_PRIVILEGE);
      // B cannot see, update or delete A's row.
      const upd = "UPDATE memory.memory_item SET content = 'z' WHERE id = $1";
      expect((await c.query(upd, [fixture('1')])).rowCount).toBe(0);
      const del = 'DELETE FROM memory.memory_item WHERE id = $1';
      expect((await c.query(del, [fixture('1')])).rowCount).toBe(0);
      // An UPDATE cannot move a row to another tenant.
      await asTenant(c, A);
      await expectDenied(
        c,
        'UPDATE memory.memory_item SET user_id = $2 WHERE id = $1',
        [fixture('1'), B],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      expect((await c.query(del, [fixture('1')])).rowCount).toBe(1);
    });
  });

  it('keeps memory_engine_reader read-only', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE memory_engine_reader');
      await expectDenied(c, ITEM_SQL, [fixture('4'), fixture('2'), A], PG_INSUFFICIENT_PRIVILEGE);
    });
  });
});
