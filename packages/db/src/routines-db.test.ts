import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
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

const PG_CHECK_VIOLATION = '23514';

const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const ROUTINE_SQL = `INSERT INTO scheduling.routine
  (id, user_id, agent_id, name, kind, cron, event_filter, prompt)
  VALUES ($1, $2, $3, 'r', $4, $5, $6, 'do it')`;

const a1 = fixture('A1');
const b1 = fixture('B1');

/** Seed users A and B, agent a1 owned by A and b1 owned by B (as the migrator). */
async function seed(c: pg.Client): Promise<void> {
  await asTenant(c, A);
  await c.query(USER_SQL, [A, `rt-${A}`]);
  await c.query(AGENT_SQL, [a1, A]);
  await asTenant(c, B);
  await c.query(USER_SQL, [B, `rt-${B}`]);
  await c.query(AGENT_SQL, [b1, B]);
  await asTenant(c, A);
}

const schedule = (c: pg.Client, id: string, user: string, agent: string): Promise<unknown> =>
  c.query(ROUTINE_SQL, [id, user, agent, 'schedule', '0 9 * * *', null]);

/**
 * Ids of the given routines visible to the current role, sorted. Scoped to the test's own
 * fixture ids so rows committed to a shared database by other suites cannot skew the result.
 */
async function visibleIds(c: pg.Client, ids: string[]): Promise<string[]> {
  const res = await c.query<{ id: string }>(
    'SELECT id FROM scheduling.routine WHERE id = ANY($1)',
    [ids],
  );
  return res.rows.map((r) => r.id).sort();
}

describe('0029_routines (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0029_routines.sql'), 'utf8');

  it('enables and forces row level security on scheduling.routine', () => {
    expect(sql).toContain('ALTER TABLE scheduling.routine ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE scheduling.routine FORCE ROW LEVEL SECURITY;');
  });

  it('is written to be re-runnable', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS scheduling.routine');
    expect(sql).toContain('DROP POLICY IF EXISTS tenant_isolation ON scheduling.routine;');
    expect(sql).not.toMatch(/ADD COLUMN(?! IF NOT EXISTS)/);
  });
});

describe.skipIf(!dbUrl)('routines (0029, integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, '0029_routines.sql'), 'utf8');
      await c.query(sql);
      await c.query(sql);
      const cols = await c.query(
        `SELECT table_schema, column_name FROM information_schema.columns
         WHERE column_name = 'routine_id' AND table_name IN ('trigger', 'task')
         ORDER BY table_schema`,
      );
      expect(cols.rows.map((r: { table_schema: string }) => r.table_schema)).toEqual([
        'runtime',
        'scheduling',
      ]);
    });
  });

  it('lets platform_api_routines create, update and delete its own routines', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_routines');
      await schedule(c, fixture('1'), A, a1);
      await c.query('UPDATE scheduling.routine SET enabled = false WHERE id = $1', [fixture('1')]);
      const row = await c.query<{ enabled: boolean; timezone: string }>(
        'SELECT enabled, timezone FROM scheduling.routine WHERE id = $1',
        [fixture('1')],
      );
      expect(row.rows[0]).toEqual({ enabled: false, timezone: 'UTC' });
      const del = await c.query('DELETE FROM scheduling.routine WHERE id = $1', [fixture('1')]);
      expect(del.rowCount).toBe(1);
    });
  });

  it("hides user A's routines from user B and blocks B's writes to them", async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_routines');
      await schedule(c, fixture('1'), A, a1);
      await c.query('RESET ROLE');
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE platform_api_routines');
      const read = 'SELECT id FROM scheduling.routine';
      expect((await c.query(read)).rowCount).toBe(0);
      const upd = await c.query("UPDATE scheduling.routine SET name = 'x' WHERE id = $1", [
        fixture('1'),
      ]);
      expect(upd.rowCount).toBe(0);
      const del = await c.query('DELETE FROM scheduling.routine WHERE id = $1', [fixture('1')]);
      expect(del.rowCount).toBe(0);
      // B cannot insert as A, nor for A's agent, even under its own user_id.
      await expectDenied(
        c,
        ROUTINE_SQL,
        [fixture('2'), A, a1, 'schedule', '0 9 * * *', null],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        ROUTINE_SQL,
        [fixture('3'), B, a1, 'schedule', '0 9 * * *', null],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await schedule(c, fixture('4'), B, b1);
      await c.query('RESET ROLE');
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_routines');
      expect((await c.query(read)).rows).toEqual([{ id: fixture('1') }]);
    });
  });

  it('keeps platform_api_reader and scheduler_service read-only', async () => {
    await inTx(async (c) => {
      await seed(c);
      await schedule(c, fixture('1'), A, a1);
      for (const role of ['platform_api_reader', 'scheduler_service']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        expect(await visibleIds(c, [fixture('1')])).toEqual([fixture('1')]);
        await expectDenied(
          c,
          ROUTINE_SQL,
          [fixture('2'), A, a1, 'schedule', '0 9 * * *', null],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await expectDenied(
          c,
          'DELETE FROM scheduling.routine WHERE id = $1',
          [fixture('1')],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await c.query('RESET ROLE');
      }
    });
  });

  it('lets scheduler_service read routines across tenants without app.user_id', async () => {
    await inTx(async (c) => {
      await seed(c);
      await schedule(c, fixture('1'), A, a1);
      await asTenant(c, B);
      await schedule(c, fixture('2'), B, b1);
      await c.query('SET LOCAL ROLE scheduler_service');
      await c.query("SELECT set_config('app.user_id', '', true)");
      const ids = [fixture('1'), fixture('2')];
      expect(await visibleIds(c, ids)).toEqual([...ids].sort());
    });
  });

  it('rejects a schedule routine without cron and an event routine without a filter', async () => {
    await inTx(async (c) => {
      await seed(c);
      await expectDenied(
        c,
        ROUTINE_SQL,
        [fixture('1'), A, a1, 'schedule', null, null],
        PG_CHECK_VIOLATION,
      );
      await expectDenied(
        c,
        ROUTINE_SQL,
        [fixture('2'), A, a1, 'event', null, null],
        PG_CHECK_VIOLATION,
      );
      await c.query(ROUTINE_SQL, [fixture('3'), A, a1, 'event', null, '{"type":"mail"}']);
      await expectDenied(
        c,
        ROUTINE_SQL,
        [fixture('4'), A, a1, 'bogus', '0 9 * * *', null],
        PG_CHECK_VIOLATION,
      );
    });
  });

  it('adds routine_id to scheduling.trigger and runtime.task', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, routine_id)
         VALUES ($1, $2, $2, 'normal', 0, $3)`,
        [fixture('5'), A, fixture('6')],
      );
      const row = await c.query<{ routine_id: string }>(
        'SELECT routine_id FROM runtime.task WHERE id = $1',
        [fixture('5')],
      );
      expect(row.rows[0]?.routine_id).toBe(fixture('6'));
    });
  });
});
