import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { A, B, asTenant, dbUrl, fixture, reapplyMigrationSql } from './__fixtures__/db.js';
import { asRole, planTx } from './__fixtures__/plan.js';
import { migrationsDir } from './migrate.js';

const MIGRATION = '0330_secret_window_erasure.sql';
const AGENT = fixture('SE1');
const OTHER_AGENT = fixture('SE2');
const VM = fixture('SE3');
const TASK = fixture('SE4');
const EVENT = fixture('SE5');
const OPEN_WINDOW = `INSERT INTO runtime.secret_window
  (user_id, agent_id, secret_id, vm_id, task_id, exec_id, expires_at)
  VALUES ($1, $2, $3, $4, $5, $6, now() + interval '10 minutes')`;
const CLOSE_WINDOW = 'UPDATE runtime.secret_window SET closed_at = now() WHERE exec_id = $1';
const MARK_END =
  'INSERT INTO runtime.secret_exec_end (user_id, task_id, exec_id) VALUES ($1, $2, $3)';

/** Creates user `id` as the session user, in tenant `id`. */
async function addUser(c: pg.Client, id: string): Promise<void> {
  await asTenant(c, id);
  await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [id, `se-${id}`]);
}

/** Inserts one secret of `user` as the secrets writer and returns its id. */
async function addSecret(c: pg.Client, user: string): Promise<string> {
  await asRole(c, 'platform_api_secrets', user);
  const { rows } = await c.query<{ id: string }>(
    `INSERT INTO runtime.user_secret (user_id, name, host, scheme)
     VALUES ($1, 'github', 'github.example.com', 'bearer') RETURNING id`,
    [user],
  );
  return rows[0]?.id ?? '';
}

/**
 * As the Guard, opens one window of `agent` for exec `exec`, ends that exec (the window closes and
 * the marker is written, as `close_secret_windows` does), and opens a second, still open window
 * under `exec-open`, so both a closed and an open window exist.
 */
async function seedWindows(c: pg.Client, user: string, agent: string): Promise<void> {
  const secret = await addSecret(c, user);
  await asRole(c, 'policy_owner', user);
  await c.query(OPEN_WINDOW, [user, agent, secret, VM, TASK, 'exec-closed']);
  await c.query(CLOSE_WINDOW, ['exec-closed']);
  await c.query(MARK_END, [user, TASK, 'exec-closed']);
  await c.query(OPEN_WINDOW, [user, agent, secret, fixture('SE6'), TASK, 'exec-open']);
}

/** Counts `table` rows of `user` (and of `agent` when given) as the table owner under `user`. */
async function count(
  c: pg.Client,
  user: string,
  table: 'secret_window' | 'secret_exec_end',
  agent?: string,
): Promise<number> {
  await asRole(c, 'runtime_owner', user);
  const byAgent = agent === undefined ? '' : ' AND agent_id = $2';
  const params = agent === undefined ? [user] : [user, agent];
  const res = await c.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM runtime.${table} WHERE user_id = $1${byAgent}`,
    params,
  );
  return res.rows[0]?.n ?? -1;
}

describe.skipIf(!dbUrl)('secret window erasure, migration 0330 (integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('removes a deleted user’s windows and exec end markers, and no other user’s', async () => {
    await planTx(async (c) => {
      await addUser(c, A);
      await addUser(c, B);
      await seedWindows(c, A, AGENT);
      await seedWindows(c, B, AGENT);
      expect(await count(c, A, 'secret_window')).toBe(2);
      expect(await count(c, A, 'secret_exec_end')).toBe(1);
      await c.query('RESET ROLE');
      await asTenant(c, A);
      await c.query('DELETE FROM registry."user" WHERE id = $1', [A]);
      expect(await count(c, A, 'secret_window')).toBe(0);
      expect(await count(c, A, 'secret_exec_end')).toBe(0);
      expect(await count(c, B, 'secret_window')).toBe(2);
      expect(await count(c, B, 'secret_exec_end')).toBe(1);
    });
  });

  it('removes a purged agent’s windows, open and closed, and no other agent’s', async () => {
    await planTx(async (c) => {
      await addUser(c, A);
      await asTenant(c, A);
      for (const [id, status] of [
        [AGENT, 'archived'],
        [OTHER_AGENT, 'active'],
      ]) {
        await c.query('INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, $3)', [
          id,
          A,
          status,
        ]);
      }
      await seedWindows(c, A, AGENT);
      const secret = (
        await c.query<{ id: string }>('SELECT id FROM runtime.user_secret WHERE user_id = $1', [A])
      ).rows[0]?.id;
      await asRole(c, 'policy_owner', A);
      await c.query(OPEN_WINDOW, [A, OTHER_AGENT, secret, VM, TASK, 'exec-other']);
      expect(await count(c, A, 'secret_window', AGENT)).toBe(2);
      await asRole(c, 'registry_service', A);
      const out = await c.query<{ outcome: string }>(
        'SELECT registry.purge_agent($1, $2) AS outcome',
        [AGENT, EVENT],
      );
      expect(out.rows[0]?.outcome).toBe('deleted');
      expect(await count(c, A, 'secret_window', AGENT)).toBe(0);
      expect(await count(c, A, 'secret_window', OTHER_AGENT)).toBe(1);
      // Markers name no agent: an agent purge leaves them for the user delete.
      expect(await count(c, A, 'secret_exec_end')).toBe(1);
    });
  });
});
