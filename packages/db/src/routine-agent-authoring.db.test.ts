import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const PG_CHECK_VIOLATION = '23514';
const SCHEDULER_REQUESTER = 'scheduler';

const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const ROUTINE_SQL = `INSERT INTO scheduling.routine
  (id, user_id, agent_id, name, kind, cron, prompt, prompt_author, created_request_id)
  VALUES ($1, $2, $3, 'r', 'schedule', '0 9 * * *', 'do it', $4, $5)`;
const TASK_SQL = `INSERT INTO runtime.task
  (id, owner_agent_id, user_id, mode, delegation_depth, requested_by, routine_id)
  VALUES ($1, $2, $3, 'normal', 0, $4, $5)`;

const a1 = fixture('A1');
const b1 = fixture('B1');
const agentAuthor = `agent:${a1}`;

async function seed(c: pg.Client): Promise<void> {
  await asTenant(c, A);
  await c.query(USER_SQL, [A, `ra-${A}`]);
  await c.query(AGENT_SQL, [a1, A]);
  await asTenant(c, B);
  await c.query(USER_SQL, [B, `ra-${B}`]);
  await c.query(AGENT_SQL, [b1, B]);
  await asTenant(c, A);
}

const routine = (
  c: pg.Client,
  id: string,
  author = 'user',
  requestId: string | null = null,
  user = A,
  agent = a1,
): Promise<unknown> => c.query(ROUTINE_SQL, [id, user, agent, author, requestId]);

/** requested_by task_principal reports for a task spawned by `routineId`, read as policy_owner. */
async function principalRequester(
  c: pg.Client,
  routineId: string,
  taskId: string,
): Promise<string> {
  await c.query(TASK_SQL, [taskId, a1, A, SCHEDULER_REQUESTER, routineId]);
  await c.query("SELECT set_config('app.user_id', '', true)");
  await c.query('SET LOCAL ROLE policy_owner');
  const res = await c.query<{ requested_by: string }>(
    'SELECT requested_by FROM policy.task_principal($1)',
    [taskId],
  );
  await c.query('RESET ROLE');
  await asTenant(c, A);
  return res.rows[0]?.requested_by ?? '';
}

describe.skipIf(!dbUrl)('routine authorship (0071, integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, '0071_routine_authorship.sql'), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('reports an agent-authored routine task as requested_by agent:<id>', async () => {
    await inTx(async (c) => {
      await seed(c);
      await routine(c, fixture('1'), agentAuthor);
      expect(await principalRequester(c, fixture('1'), fixture('T1'))).toBe(agentAuthor);
    });
  });

  it('keeps a user-authored routine task requested_by scheduler', async () => {
    await inTx(async (c) => {
      await seed(c);
      await routine(c, fixture('1'));
      expect(await principalRequester(c, fixture('1'), fixture('T1'))).toBe(SCHEDULER_REQUESTER);
    });
  });

  it('rejects a prompt_author that is neither user nor agent:<ulid>', async () => {
    await inTx(async (c) => {
      await seed(c);
      for (const junk of ['admin', 'agent:', 'agent:not-a-ulid', `Agent:${a1}`, `agent:${a1}x`]) {
        await expectDenied(c, ROUTINE_SQL, [fixture('2'), A, a1, junk, null], PG_CHECK_VIOLATION);
      }
    });
  });

  it('rejects a duplicate (user_id, created_request_id) but allows NULLs and other users', async () => {
    await inTx(async (c) => {
      await seed(c);
      await routine(c, fixture('1'), 'user', fixture('R'));
      await routine(c, fixture('2'));
      await routine(c, fixture('3'));
      await expectDenied(
        c,
        ROUTINE_SQL,
        [fixture('4'), A, a1, 'user', fixture('R')],
        PG_UNIQUE_VIOLATION,
      );
      await asTenant(c, B);
      await routine(c, fixture('5'), 'user', fixture('R'), B, b1);
    });
  });

  it('lets platform_api_routines write an agent-authored routine only for its own user', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_routines');
      await routine(c, fixture('3'), agentAuthor);
      const row = await c.query<{ prompt_author: string }>(
        'SELECT prompt_author FROM scheduling.routine WHERE id = $1',
        [fixture('3')],
      );
      expect(row.rows).toEqual([{ prompt_author: agentAuthor }]);
      // Another user's agent is refused by the WITH CHECK, even under its own user_id.
      await expectDenied(
        c,
        ROUTINE_SQL,
        [fixture('4'), A, b1, agentAuthor, null],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('lets agent_worker_routines read only its own user rows and write none (0111)', async () => {
    await inTx(async (c) => {
      await seed(c);
      await routine(c, fixture('1'));
      await routine(c, fixture('3'), agentAuthor);
      await asTenant(c, B);
      await routine(c, fixture('2'), 'user', null, B, b1);
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE agent_worker_routines');
      const seen = await c.query<{ id: string }>(
        'SELECT id FROM scheduling.routine WHERE id = ANY($1) ORDER BY id',
        [[fixture('1'), fixture('2'), fixture('3')]],
      );
      expect(seen.rows.map((r) => r.id)).toEqual([fixture('1'), fixture('3')]);
      await expectDenied(
        c,
        ROUTINE_SQL,
        [fixture('4'), A, a1, agentAuthor, null],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        "UPDATE scheduling.routine SET name = 'x' WHERE id = $1",
        [fixture('1')],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        'DELETE FROM scheduling.routine WHERE id = $1',
        [fixture('1')],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });
});
