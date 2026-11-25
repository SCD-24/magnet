import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const PG_CHECK_VIOLATION = '23514';
const a1 = fixture('A1');
const agentAuthor = `agent:${a1}`;

const TRIGGER_SQL = `INSERT INTO scheduling."trigger"
  (id, user_id, agent_id, definition_version, kind, spec, goal, next_fire_at, goal_author)
  VALUES ($1, $2, $3, 0, 'schedule', '{"schedule":"0 * * * *"}', 'g', now(), $4)`;
const TASK_SQL = `INSERT INTO runtime.task
  (id, owner_agent_id, user_id, mode, delegation_depth, requested_by, routine_id, goal_author)
  VALUES ($1, $2, $3, 'normal', 0, 'scheduler', $4, $5)`;

/** goal_author task_principal reports for a task, read as policy_owner. */
async function principalGoalAuthor(c: pg.Client, taskId: string): Promise<string | null> {
  await c.query("SELECT set_config('app.user_id', '', true)");
  await c.query('SET LOCAL ROLE policy_owner');
  const res = await c.query<{ goal_author: string | null }>(
    'SELECT goal_author FROM policy.task_principal($1)',
    [taskId],
  );
  await c.query('RESET ROLE');
  await asTenant(c, A);
  const [row, ...rest] = res.rows;
  expect(rest).toHaveLength(0);
  if (row === undefined) throw new Error(`no task_principal row for `);
  return row.goal_author;
}

describe.skipIf(!dbUrl)('goal author on trigger and task (0226, integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, '0226_routine_goal_author.sql'), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('reports the stored goal author, and null for a task that has none', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE runtime_owner');
      const task = (id: string, author: string | null) =>
        c.query(TASK_SQL, [id, a1, A, fixture('R1'), author]);
      await task(fixture('T1'), 'user');
      await task(fixture('T2'), agentAuthor);
      await task(fixture('T3'), null);
      await c.query('RESET ROLE');
      expect(await principalGoalAuthor(c, fixture('T1'))).toBe('user');
      expect(await principalGoalAuthor(c, fixture('T2'))).toBe(agentAuthor);
      // A task written before the column existed has no value: the Guard reads it as untrusted.
      expect(await principalGoalAuthor(c, fixture('T3'))).toBeNull();
    });
  });

  it('rejects a goal_author that is neither user nor agent:<ulid>', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE runtime_owner');
      for (const junk of ['admin', 'agent:', 'agent:not-a-ulid', `Agent:${a1}`, `agent:${a1}x`]) {
        const params = [fixture('T4'), a1, A, fixture('R1'), junk];
        await expectDenied(c, TASK_SQL, params, PG_CHECK_VIOLATION);
      }
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE scheduler_service');
      for (const junk of ['admin', 'agent:', `agent:${a1}x`]) {
        const params = [fixture('G1'), A, a1, junk];
        await expectDenied(c, TRIGGER_SQL, params, PG_CHECK_VIOLATION);
      }
    });
  });

  it('lets the scheduler write the author on a trigger and leaves existing triggers null', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE scheduler_service');
      await c.query(TRIGGER_SQL, [fixture('G2'), A, a1, agentAuthor]);
      await c.query(
        `INSERT INTO scheduling."trigger" (id, user_id, agent_id, definition_version, kind, spec)
         VALUES ($1, $2, $3, 1, 'schedule', '{"schedule":"0 * * * *"}')`,
        [fixture('G3'), A, a1],
      );
      const rows = await c.query<{ id: string; goal_author: string | null }>(
        'SELECT id, goal_author FROM scheduling."trigger" WHERE id = ANY($1) ORDER BY id',
        [[fixture('G2'), fixture('G3')]],
      );
      expect(rows.rows).toEqual([
        { id: fixture('G2'), goal_author: agentAuthor },
        { id: fixture('G3'), goal_author: null },
      ]);
    });
  });
});
