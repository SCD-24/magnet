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
  reapplyMigrationSql,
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

const SPEND_FILE = '0049_agent_period_spend.sql';
const SPEND_FN = 'usage.agent_period_spend(text, text, text, timestamptz)';
const EVENT_AT_SQL = `INSERT INTO event_log.event (id, agent_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, 'step.model_call', $3, $4, $5, 'agent-worker', 'untrusted')`;
const SPEND_SQL =
  'SELECT spent::text, estimated::text, complete FROM usage.agent_period_spend($1, $2, $3, $4)';

describe.skipIf(!dbUrl)('usage.agent_period_spend (0049, integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, SPEND_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('is SECURITY INVOKER and executable by the worker and budgets roles only', async () => {
    await inTx(async (c) => {
      const fn = await c.query<{ prosecdef: boolean }>(
        `SELECT prosecdef FROM pg_proc WHERE oid = '${SPEND_FN}'::regprocedure`,
      );
      expect(fn.rows).toEqual([{ prosecdef: false }]);
      const grants = await c.query<{ role: string; allowed: boolean }>(
        `SELECT r AS role, has_function_privilege(r, '${SPEND_FN}', 'EXECUTE') AS allowed
         FROM unnest(ARRAY['agent_worker_writer', 'platform_api_budgets',
           'platform_api_reader', 'runtime_service']) AS r ORDER BY r`,
      );
      expect(grants.rows).toEqual([
        { role: 'agent_worker_writer', allowed: true },
        { role: 'platform_api_budgets', allowed: true },
        { role: 'platform_api_reader', allowed: false },
        { role: 'runtime_service', allowed: false },
      ]);
    });
  });

  it('sums the period in the zone, flags estimates and stays inside the tenant', async () => {
    await inTx(async (c) => {
      await seed(c);
      const at = new Date('2026-10-25T22:45:00Z'); // 23:45 Berlin on the 25th, DST ends that night
      const events: [string, Date, Record<string, unknown>][] = [
        ['P1', new Date('2026-10-25T21:30:00Z'), { costUsdMicros: 100, pricingKnown: true }],
        ['P2', new Date('2026-10-25T22:00:00Z'), { costUsdMicros: 40, costEstimated: true }],
        ['P3', new Date('2026-10-24T21:30:00Z'), { costUsdMicros: 1000, pricingKnown: true }],
        ['P4', new Date('2026-09-30T22:30:00Z'), { costUsdMicros: 5000, pricingKnown: true }],
      ];
      for (const [id, when, payload] of events) {
        await c.query(EVENT_AT_SQL, [fixture(id), a1, JSON.stringify(payload), when, A]);
      }
      await asTenant(c, B);
      await c.query(EVENT_AT_SQL, [fixture('P5'), b1, '{"costUsdMicros":7}', at, B]);
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE agent_worker_writer');
      const berlin = 'Europe/Berlin';
      expect((await c.query(SPEND_SQL, [a1, 'day', berlin, at])).rows).toEqual([
        { spent: '140', estimated: '40', complete: false },
      ]);
      expect((await c.query(SPEND_SQL, [a1, 'month', berlin, at])).rows).toEqual([
        { spent: '6140', estimated: '40', complete: false },
      ]);
      expect((await c.query(SPEND_SQL, [a1, 'month', 'UTC', at])).rows).toEqual([
        { spent: '1140', estimated: '40', complete: false },
      ]);
      expect((await c.query(SPEND_SQL, [b1, 'day', berlin, at])).rows).toEqual([
        { spent: '0', estimated: '0', complete: true },
      ]);
      await expectDenied(c, SPEND_SQL, [a1, 'week', berlin, at], '22023');
    });
  });
});

describe.skipIf(!dbUrl)('runtime.agent_budget (0045, integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, '0045_agent_budgets.sql'), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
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

const DEFAULT_SQL = `INSERT INTO runtime.agent_budget_default (user_id, daily_usd_micros, monthly_usd_micros)
  VALUES ($1, $2, $3)`;

describe.skipIf(!dbUrl)('runtime.agent_budget_default (0225, integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, '0225_agent_budget_default.sql'), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('lets platform_api_budgets insert, update and delete, and the reader and worker only read', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_budgets');
      await c.query(DEFAULT_SQL, [A, 1_000_000, null]);
      await c.query(
        'UPDATE runtime.agent_budget_default SET monthly_usd_micros = 5, version = version + 1',
      );
      await c.query('RESET ROLE');
      for (const role of ['platform_api_reader', 'agent_worker_writer']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        const rows = await c.query(
          'SELECT user_id, daily_usd_micros, monthly_usd_micros, version FROM runtime.agent_budget_default',
        );
        expect(rows.rows).toEqual([
          { user_id: A, daily_usd_micros: '1000000', monthly_usd_micros: '5', version: 2 },
        ]);
        await expectDenied(c, DEFAULT_SQL, [A, 5, 5], PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(
          c,
          'UPDATE runtime.agent_budget_default SET daily_usd_micros = 5',
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await expectDenied(
          c,
          'DELETE FROM runtime.agent_budget_default',
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await c.query('RESET ROLE');
      }
      await c.query('SET LOCAL ROLE platform_api_budgets');
      const del = await c.query('DELETE FROM runtime.agent_budget_default');
      expect(del.rowCount).toBe(1);
    });
  });

  it("hides A's default from B and refuses B's writes for A", async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_budgets');
      await c.query(DEFAULT_SQL, [A, 1_000_000, 30_000_000]);
      await c.query('RESET ROLE');
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE platform_api_budgets');
      expect((await c.query('SELECT 1 FROM runtime.agent_budget_default')).rowCount).toBe(0);
      expect(
        (await c.query('UPDATE runtime.agent_budget_default SET daily_usd_micros = 1')).rowCount,
      ).toBe(0);
      expect((await c.query('DELETE FROM runtime.agent_budget_default')).rowCount).toBe(0);
      await expectDenied(c, DEFAULT_SQL, [A, 1, 1], PG_INSUFFICIENT_PRIVILEGE);
      await c.query(DEFAULT_SQL, [B, null, null]);
      await c.query('RESET ROLE');
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_budgets');
      const rows = await c.query<{ user_id: string }>(
        'SELECT user_id FROM runtime.agent_budget_default',
      );
      expect(rows.rows).toEqual([{ user_id: A }]);
    });
  });

  it('rejects limits that are not positive but accepts both NULL (no limit)', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_budgets');
      for (const [daily, monthly] of [
        [0, null],
        [null, 0],
        [-5, 10],
      ] as const) {
        await expectDenied(c, DEFAULT_SQL, [A, daily, monthly], PG_CHECK_VIOLATION);
      }
      await c.query(DEFAULT_SQL, [A, null, null]);
    });
  });

  it('lets platform_api_budgets delete an agent budget row and nobody else', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_budgets');
      await c.query(BUDGET_SQL, [A, a1, 1_000_000, null]);
      await c.query('RESET ROLE');
      for (const role of ['platform_api_reader', 'agent_worker_writer']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(c, 'DELETE FROM runtime.agent_budget', [], PG_INSUFFICIENT_PRIVILEGE);
        await c.query('RESET ROLE');
      }
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE platform_api_budgets');
      expect((await c.query('DELETE FROM runtime.agent_budget')).rowCount).toBe(0);
      await c.query('RESET ROLE');
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_budgets');
      expect(
        (await c.query('DELETE FROM runtime.agent_budget WHERE agent_id = $1', [a1])).rowCount,
      ).toBe(1);
    });
  });
});
