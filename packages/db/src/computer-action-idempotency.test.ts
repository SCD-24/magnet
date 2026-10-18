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
} from './__fixtures__/db.js';

const FILE = '0048_computer_action_idempotency.sql';

const DECISION_SQL = `INSERT INTO policy.policy_decision
  (id, user_id, agent_id, task_id, action_hash, outcome, stage, reason, decided_at, request_id, tool_ref)
  VALUES ($1, $2, $3, $4, '\\x00', 'allow', 's', 'r', now(), $5, 'computer@1:click')`;
const EXECUTION_SQL = `INSERT INTO computer.action_execution (decision_id, user_id, agent_id, status)
  VALUES ($1, $2, $3, 'executed')`;

const agent = fixture('A1');
const task = fixture('T1');
const request = fixture('R1');
const d1 = fixture('D1');
const d2 = fixture('D2');
const d3 = fixture('D3');

/** Run `fn` as policy_owner (the guard's inherited role) for tenant A. */
async function asGuard(c: pg.Client, fn: () => Promise<void>): Promise<void> {
  await c.query('SET LOCAL ROLE policy_owner');
  await asTenant(c, A);
  await fn();
  await c.query('RESET ROLE');
}

describe(`${FILE} (static)`, () => {
  const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');

  it('supersedes decisions, replaces the one-allow index and adds result columns', () => {
    expect(sql).toContain('superseded_at timestamptz');
    expect(sql).toContain('policy_decision_one_live_allow_per_request');
    expect(sql).toContain("WHERE outcome = 'allow' AND superseded_at IS NULL");
    expect(sql).toContain('DROP INDEX IF EXISTS policy.policy_decision_one_allow_per_request');
    expect(sql).toContain('(task_id, request_id)');
    expect(sql).toContain('result_summary text');
    expect(sql).not.toMatch(/PASSWORD|LOGIN/i);
  });
});

describe.skipIf(!dbUrl)('computer action idempotency (0048, integration)', () => {
  it('allows one live ALLOW per request id, and a fresh one once the old is superseded', async () => {
    await inTx(async (c) => {
      await asGuard(c, async () => {
        await c.query(DECISION_SQL, [d1, A, agent, task, request]);
        await c.query('SAVEPOINT s');
        await expect(c.query(DECISION_SQL, [d2, A, agent, task, request])).rejects.toMatchObject({
          code: PG_UNIQUE_VIOLATION,
        });
        await c.query('ROLLBACK TO SAVEPOINT s');
        await c.query('UPDATE policy.policy_decision SET superseded_at = now() WHERE id = $1', [
          d1,
        ]);
        await c.query(DECISION_SQL, [d2, A, agent, task, request]);
        const live = await c.query(
          'SELECT id FROM policy.policy_decision WHERE request_id = $1 AND superseded_at IS NULL',
          [request],
        );
        expect(live.rows).toEqual([{ id: d2 }]);
      });
    });
  });

  it('lets the guard read which decisions executed, per tenant, and nothing else', async () => {
    await inTx(async (c) => {
      await asGuard(c, async () => {
        await c.query(DECISION_SQL, [d1, A, agent, task, request]);
      });
      await c.query('SET LOCAL ROLE computer_service');
      await c.query(EXECUTION_SQL, [d1, A, agent]);
      await c.query(
        "UPDATE computer.action_execution SET result_summary = 'clicked', finished_at = now()",
      );
      await c.query('RESET ROLE');
      await asGuard(c, async () => {
        const seen = await c.query(
          'SELECT decision_id FROM computer.action_execution WHERE decision_id = $1',
          [d1],
        );
        expect(seen.rows).toEqual([{ decision_id: d1 }]);
        await expectDenied(
          c,
          'SELECT result_summary FROM computer.action_execution',
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      });
      await c.query('SET LOCAL ROLE policy_owner');
      await asTenant(c, B);
      expect((await c.query('SELECT 1 FROM computer.action_execution')).rowCount).toBe(0);
    });
  });

  it('lets computer_service read superseded_at on a decision', async () => {
    await inTx(async (c) => {
      await asGuard(c, async () => {
        await c.query(DECISION_SQL, [d3, A, agent, task, request]);
      });
      await c.query('SET LOCAL ROLE computer_service');
      const r = await c.query('SELECT superseded_at FROM policy.policy_decision WHERE id = $1', [
        d3,
      ]);
      expect(r.rows).toEqual([{ superseded_at: null }]);
    });
  });

  it('re-applies 0048 cleanly, twice in a row', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');
      await c.query(sql);
      await c.query(sql);
    });
  });
});
