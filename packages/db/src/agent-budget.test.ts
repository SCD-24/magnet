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
const BUDGET_SQL = `INSERT INTO runtime.agent_budget (user_id, agent_id, daily_usd_micros, monthly_usd_micros)
  VALUES ($1, $2, $3, $4)`;
const EVENT_SQL = `INSERT INTO event_log.event (id, agent_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, '{}', now(), $4, 'agent-worker', 'untrusted')`;

const a1 = fixture('A1');
const b1 = fixture('B1');

/** Seed users A and B, agent a1 owned by A and b1 owned by B (as the migrator). */
async function seed(c: pg.Client): Promise<void> {
  await asTenant(c, A);
  await c.query(USER_SQL, [A, `ab-${A}`]);
  await c.query(AGENT_SQL, [a1, A]);
  await asTenant(c, B);
  await c.query(USER_SQL, [B, `ab-${B}`]);
  await c.query(AGENT_SQL, [b1, B]);
  await asTenant(c, A);
}

describe('0045_agent_budgets (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0045_agent_budgets.sql'), 'utf8');

  it('forces row level security, creates a NOLOGIN role and is re-runnable', () => {
    expect(sql).toContain('ALTER TABLE runtime.agent_budget ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE runtime.agent_budget FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS runtime.agent_budget');
    expect(sql).toContain('CREATE ROLE platform_api_budgets NOLOGIN;');
    expect(sql).not.toMatch(/\bLOGIN PASSWORD\b/);
    expect(sql).toContain('DROP POLICY IF EXISTS agent_worker_select_types ON event_log.event;');
  });
});

describe.skipIf(!dbUrl)('runtime.agent_budget (0045, integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, '0045_agent_budgets.sql'), 'utf8');
      await c.query(sql);
      await c.query(sql);
    });
  });

  it('lets platform_api_budgets write and the reader and worker read, with defaults', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_budgets');
      await c.query(BUDGET_SQL, [A, a1, 1_000_000, null]);
      await c.query('UPDATE runtime.agent_budget SET version = version + 1 WHERE agent_id = $1', [
        a1,
      ]);
      await c.query('RESET ROLE');
      for (const role of ['platform_api_reader', 'agent_worker_writer']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        const row = await c.query<{
          daily_usd_micros: string;
          monthly_usd_micros: string | null;
          timezone: string;
          version: number;
        }>(
          'SELECT daily_usd_micros, monthly_usd_micros, timezone, version FROM runtime.agent_budget',
        );
        expect(row.rows).toEqual([
          { daily_usd_micros: '1000000', monthly_usd_micros: null, timezone: 'UTC', version: 2 },
        ]);
        await expectDenied(c, BUDGET_SQL, [A, a1, 5, 5], PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(
          c,
          'UPDATE runtime.agent_budget SET daily_usd_micros = 5',
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await c.query('RESET ROLE');
      }
    });
  });

  it("hides A's budget from B and refuses B's writes for A or A's agent", async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_budgets');
      await c.query(BUDGET_SQL, [A, a1, 1_000_000, 30_000_000]);
      await c.query('RESET ROLE');
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE platform_api_budgets');
      expect((await c.query('SELECT 1 FROM runtime.agent_budget')).rowCount).toBe(0);
      const upd = await c.query('UPDATE runtime.agent_budget SET daily_usd_micros = 1');
      expect(upd.rowCount).toBe(0);
      await expectDenied(c, BUDGET_SQL, [A, a1, 1, 1], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, BUDGET_SQL, [B, a1, 1, 1], PG_INSUFFICIENT_PRIVILEGE);
      await c.query(BUDGET_SQL, [B, b1, 2_000_000, null]);
      await c.query('RESET ROLE');
      for (const role of ['platform_api_reader', 'agent_worker_writer']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        const rows = await c.query<{ user_id: string }>('SELECT user_id FROM runtime.agent_budget');
        expect(rows.rows).toEqual([{ user_id: B }]);
        await c.query('RESET ROLE');
      }
    });
  });

  it('rejects limits that are not positive', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_budgets');
      for (const [daily, monthly] of [
        [0, null],
        [null, 0],
        [-5, 10],
      ] as const) {
        await expectDenied(c, BUDGET_SQL, [A, a1, daily, monthly], PG_CHECK_VIOLATION);
      }
      await c.query(BUDGET_SQL, [A, a1, null, null]);
    });
  });

  it('lets agent_worker_writer select step.model_call events and no other type', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query(EVENT_SQL, [fixture('E1'), a1, 'step.model_call', A]);
      await c.query(EVENT_SQL, [fixture('E2'), a1, 'agent.reply', A]);
      await c.query(EVENT_SQL, [fixture('E3'), a1, 'task.created', A]);
      await c.query('SET LOCAL ROLE agent_worker_writer');
      const rows = await c.query<{ type: string }>('SELECT type FROM event_log.event');
      expect(rows.rows).toEqual([{ type: 'step.model_call' }]);
      await c.query('RESET ROLE');
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE agent_worker_writer');
      expect((await c.query('SELECT 1 FROM event_log.event')).rowCount).toBe(0);
    });
  });
});
