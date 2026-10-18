import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrate, migrationsDir } from './migrate.js';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';

const file = '0047_memory_admin.sql';
const sql = (): string => readFileSync(resolve(migrationsDir, file), 'utf8');

describe('0047_memory_admin (static)', () => {
  it('adds created_at and version idempotently, plus the listing index', () => {
    expect(sql()).toContain(
      'ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()',
    );
    expect(sql()).toContain('ADD COLUMN IF NOT EXISTS version int NOT NULL DEFAULT 1');
    expect(sql()).toContain('ON memory.memory_item (user_id, agent_id, updated_at DESC)');
  });

  it('creates the writer role NOLOGIN, only when missing, and never a password', () => {
    expect(sql()).toContain('CREATE ROLE memory_engine_writer NOLOGIN');
    expect(sql()).toContain(
      "IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memory_engine_writer')",
    );
    expect(sql()).toContain(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON memory.memory_item TO memory_engine_writer',
    );
  });

  it('restates tenant_isolation with an explicit WITH CHECK and keeps FORCE RLS in 0009', () => {
    const policy = /CREATE POLICY tenant_isolation ON memory\.memory_item\s+USING[\s\S]*?;/.exec(
      sql(),
    );
    expect(policy?.[0]).toContain("WITH CHECK (user_id = current_setting('app.user_id', true))");
    expect(readFileSync(resolve(migrationsDir, '0009_memory.sql'), 'utf8')).toContain(
      'ALTER TABLE memory.memory_item FORCE ROW LEVEL SECURITY;',
    );
  });
});

const ITEM_SQL = `INSERT INTO memory.memory_item
  (id, scope, agent_id, trust, source, content, user_id, kind, confidence, updated_at)
  VALUES ($1, 'private', $2, 'trusted', 'user', 'x', $3, 'fact', 1, now())`;

describe.skipIf(!dbUrl)('0047_memory_admin (integration)', () => {
  it('re-applies as a no-op and defaults version and created_at', async () => {
    await migrate(dbUrl);
    expect(await migrate(dbUrl)).toEqual([]);
    await inTx(async (c) => {
      await c.query(sql());
      await c.query(sql());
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
