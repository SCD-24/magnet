import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const FILE = '0060_computer_action_supersede_released.sql';

const DECISION_SQL = `INSERT INTO policy.policy_decision
  (id, user_id, agent_id, task_id, action_hash, outcome, stage, reason, decided_at, request_id, tool_ref)
  VALUES ($1, $2, $3, $4, '\\x00', 'allow', 's', 'r', now(), $5, 'computer@1:click')`;
const EXECUTION_SQL = `INSERT INTO computer.action_execution (decision_id, user_id, agent_id, status)
  VALUES ($1, $2, $3, 'released')`;

const agent = fixture('A2');
const task = fixture('T2');
const request = fixture('R2');
const d1 = fixture('D4');

/** Run `fn` as policy_owner (the guard's inherited role) for tenant A. */
async function asGuard(c: pg.Client, fn: () => Promise<void>): Promise<void> {
  await c.query('SET LOCAL ROLE policy_owner');
  await asTenant(c, A);
  await fn();
  await c.query('RESET ROLE');
}

describe.skipIf(!dbUrl)(
  'computer action supersede of released executions (0060, integration)',
  () => {
    it('lets the guard read whether an execution was released, and not its result', async () => {
      await inTx(async (c) => {
        await asGuard(c, async () => {
          await c.query(DECISION_SQL, [d1, A, agent, task, request]);
        });
        await c.query('SET LOCAL ROLE computer_service');
        await asTenant(c, A);
        await c.query(EXECUTION_SQL, [d1, A, agent]);
        await c.query('RESET ROLE');
        await asGuard(c, async () => {
          const seen = await c.query(
            'SELECT decision_id, status FROM computer.action_execution WHERE decision_id = $1',
            [d1],
          );
          expect(seen.rows).toEqual([{ decision_id: d1, status: 'released' }]);
          await expectDenied(
            c,
            'SELECT result_summary FROM computer.action_execution',
            [],
            PG_INSUFFICIENT_PRIVILEGE,
          );
        });
      });
    });

    it('re-applies 0060 cleanly, twice in a row', async () => {
      await inTx(async (c) => {
        const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');
        await reapplyMigrationSql(c, sql);
        await reapplyMigrationSql(c, sql);
      });
    });
  },
);
