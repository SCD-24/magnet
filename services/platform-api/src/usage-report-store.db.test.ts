/**
 * The usage report day claim over a real Postgres (#977 F2b, migration 0248; infosec L1 on #1104).
 *
 * Two claims that straddle UTC midnight insert different `day` values, so the unique key does not
 * stop them, and under READ COMMITTED neither sees the other's uncommitted row in the 20-hour
 * check. `claimUsageReportDay` takes a transaction advisory lock first. The race is staged with
 * two sessions: the first claims "yesterday" and stays open, the second claims "today" and must
 * wait for it, then see its row and claim nothing. A control run without the lock shows the race
 * is real, so the test cannot pass for the wrong reason.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it.
 */
import { createPool, migrate } from '@magnet/db';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CLAIM_LOCK_SQL, CLAIM_SQL, claimUsageReportDay } from './usage-report-store.js';

const databaseUrl = process.env.DATABASE_URL;
const ROLE_SQL = 'SET LOCAL ROLE platform_api_usage_report';
const TODAY_EXPR = "(now() AT TIME ZONE 'UTC')::date";
const YESTERDAY_EXPR = "((now() AT TIME ZONE 'UTC')::date - 1)";
/** The production claim, with the day it claims replaced (the other side of midnight). */
const claimFor = (dayExpr: string): string => {
  expect(CLAIM_SQL).toContain(TODAY_EXPR);
  return CLAIM_SQL.replace(TODAY_EXPR, dayExpr);
};

describe.skipIf(databaseUrl === undefined)('usage report day claim (requires DATABASE_URL)', () => {
  let admin: pg.Pool;
  let api: pg.Pool;

  /** A session inside an open transaction as the report role. */
  const open = async (): Promise<pg.Client> => {
    const c = new pg.Client({ connectionString: databaseUrl });
    await c.connect();
    await c.query('BEGIN');
    await c.query(ROLE_SQL);
    return c;
  };

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    api = createPool(databaseUrl ?? '');
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM runtime.usage_report_log');
  });
  afterAll(async () => {
    await admin.query('DELETE FROM runtime.usage_report_log');
    await api.end();
    await admin.end();
  });

  /** Two overlapping claims, "yesterday" first, then "today"; returns the rows each got. */
  async function straddleMidnight(withLock: boolean): Promise<{ first: number; second: number }> {
    const a = await open();
    const b = await open();
    try {
      if (withLock) await a.query(CLAIM_LOCK_SQL);
      const first = await a.query(claimFor(YESTERDAY_EXPR));
      // b starts while a is uncommitted. With the lock it waits here until a commits.
      const second = (async () => {
        if (withLock) await b.query(CLAIM_LOCK_SQL);
        return b.query(claimFor(TODAY_EXPR));
      })();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await a.query('COMMIT');
      const secondRows = await second;
      await b.query('COMMIT');
      return { first: first.rows.length, second: secondRows.rows.length };
    } finally {
      await a.end();
      await b.end();
    }
  }

  it('control: without the lock both midnight-straddling claims win (the race is real)', async () => {
    expect(await straddleMidnight(false)).toEqual({ first: 1, second: 1 });
  });

  it('with the lock the second claim waits, sees the first row and claims nothing', async () => {
    expect(await straddleMidnight(true)).toEqual({ first: 1, second: 0 });
    const { rows } = await admin.query('SELECT day FROM runtime.usage_report_log');
    expect(rows).toHaveLength(1);
  });

  it('claimUsageReportDay: concurrent callers get one id in total, and a later call none', async () => {
    const ids = await Promise.all(Array.from({ length: 6 }, () => claimUsageReportDay(api)));
    expect(ids.filter((id) => id !== undefined)).toHaveLength(1);
    expect(await claimUsageReportDay(api)).toBeUndefined();
    const { rows } = await admin.query('SELECT outcome FROM runtime.usage_report_log');
    expect(rows).toEqual([{ outcome: 'pending' }]);
  });

  it('claimUsageReportDay: refuses when a row started an hour ago on another day', async () => {
    await admin.query(
      `INSERT INTO runtime.usage_report_log (day, outcome, started_at)
       VALUES ((now() AT TIME ZONE 'UTC')::date - 1, 'ok', now() - interval '1 hour')`,
    );
    expect(await claimUsageReportDay(api)).toBeUndefined();
  });

  it('releases the lock when the claim transaction ends', async () => {
    await claimUsageReportDay(api);
    const { rows } = await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'",
    );
    expect(rows[0]?.n).toBe(0);
  });
});
