import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { asTenant, dbUrl, fixture, inTx } from './__fixtures__/db.js';

const BACKFILL_FILE = '0054_task_definition_version_backfill.sql';
const ACTIVE_VERSION = 3;

describe('0054_task_definition_version_backfill (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, BACKFILL_FILE), 'utf8');

  it('only fills NULL versions of unfinished tasks, without schema or RLS policy changes', () => {
    expect(sql).toContain('t.definition_version IS NULL');
    expect(sql).toContain('a.active_definition_version IS NOT NULL');
    expect(sql).toContain(
      "t.status IN ('queued', 'running', 'awaiting_approval', 'awaiting_control')",
    );
    expect(sql).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);
    expect(sql).not.toMatch(/CREATE POLICY|DROP POLICY|ALTER POLICY|^\s*(GRANT|REVOKE)\s/im);
  });

  it('restores FORCE RLS on both tables after the backfill', () => {
    const backfill = sql.indexOf('UPDATE runtime.task');
    for (const table of ['runtime.task', 'registry.agent']) {
      const lift = sql.indexOf(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY;`);
      const restore = sql.indexOf(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
      expect(lift).toBeGreaterThan(-1);
      expect(backfill).toBeGreaterThan(lift);
      expect(restore).toBeGreaterThan(backfill);
    }
  });
});

describe.skipIf(!dbUrl)('runtime.task definition_version backfill (0054, integration)', () => {
  const user = fixture('TV1');
  const agent = fixture('TV2');
  const unversioned = fixture('TV3');
  const tasks = {
    queued: fixture('TV4'),
    running: fixture('TV5'),
    awaiting_approval: fixture('TV6'),
    awaiting_control: fixture('TV7'),
    completed: fixture('TV8'),
    failed: fixture('TV9'),
  };
  const orphan = fixture('TVA');
  const pinned = fixture('TVB');

  it('pins unfinished legacy tasks to the active version, leaves terminal ones NULL, re-runs cleanly', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        user,
        `tv-${user}`,
      ]);
      const insertAgent =
        'INSERT INTO registry.agent (id, owner_id, active_definition_version) VALUES ($1, $2, $3)';
      await c.query(insertAgent, [agent, user, ACTIVE_VERSION]);
      await c.query(insertAgent, [unversioned, user, null]);
      const insertTask = `INSERT INTO runtime.task
        (id, owner_agent_id, user_id, mode, delegation_depth, status, definition_version)
        VALUES ($1, $2, $3, 'normal', 0, $4, $5)`;
      for (const [status, id] of Object.entries(tasks)) {
        await c.query(insertTask, [id, agent, user, status, null]);
      }
      // An unfinished task whose agent has no active version, and one already pinned.
      await c.query(insertTask, [orphan, unversioned, user, 'queued', null]);
      await c.query(insertTask, [pinned, agent, user, 'running', 1]);
      // The migrator runs without a tenant, so the backfill must not depend on app.user_id.
      await asTenant(c, '');
      const sql = readFileSync(resolve(migrationsDir, BACKFILL_FILE), 'utf8');
      await c.query(sql);
      await c.query(sql);
      await asTenant(c, user);
      const rows = await c.query<{ id: string; definition_version: number | null }>(
        'SELECT id, definition_version FROM runtime.task WHERE user_id = $1',
        [user],
      );
      expect(Object.fromEntries(rows.rows.map((r) => [r.id, r.definition_version]))).toEqual({
        [tasks.queued]: ACTIVE_VERSION,
        [tasks.running]: ACTIVE_VERSION,
        [tasks.awaiting_approval]: ACTIVE_VERSION,
        [tasks.awaiting_control]: ACTIVE_VERSION,
        [tasks.completed]: null,
        [tasks.failed]: null,
        [orphan]: null,
        [pinned]: 1,
      });
      const force = await c.query<{ relname: string; forced: boolean }>(
        `SELECT relname, relforcerowsecurity AS forced FROM pg_class
          WHERE oid IN ('runtime.task'::regclass, 'registry.agent'::regclass)`,
      );
      expect(force.rows.every((r) => r.forced)).toBe(true);
    });
  });
});
