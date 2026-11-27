import pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  dbUrl,
  expectDenied,
  inTx,
} from './__fixtures__/db.js';

const ROLE = 'SET LOCAL ROLE platform_api_usage_report';
const COUNT = 'SELECT * FROM registry.count_accounts()';
const CLAIM = `INSERT INTO runtime.usage_report_log (day, outcome)
  SELECT (now() AT TIME ZONE 'UTC')::date, 'pending'
  WHERE NOT EXISTS (SELECT 1 FROM runtime.usage_report_log WHERE started_at > now() - interval '20 hours')
  ON CONFLICT (day) DO NOTHING RETURNING id`;

/** Run `fn` as the usage report role, then go back to the session role. */
async function asReportRole<T>(c: pg.Client, fn: () => Promise<T>): Promise<T> {
  await c.query(ROLE);
  try {
    return await fn();
  } finally {
    await c.query('RESET ROLE');
  }
}

/** Remove today's rows so a claim in a test does not depend on what other files left. */
async function clearLog(c: pg.Client): Promise<void> {
  await c.query('DELETE FROM runtime.usage_report_log');
}

describe.skipIf(!dbUrl)('usage report role and log (0248) (integration)', () => {
  it('lets the role execute count_accounts and read no registry table', async () => {
    await inTx(async (c) => {
      await asReportRole(c, async () => {
        const res = await c.query<{ total: number }>(COUNT);
        expect(res.rows).toHaveLength(1);
        await expectDenied(
          c,
          'SELECT * FROM registry."user" LIMIT 1',
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await expectDenied(
          c,
          'SELECT * FROM registry.account_status LIMIT 1',
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await expectDenied(
          c,
          'SELECT * FROM runtime.instance_license',
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      });
    });
  });

  it('gives other roles no access to the function or the log', async () => {
    await inTx(async (c) => {
      for (const role of ['platform_api_reader', 'platform_api_license']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(c, COUNT, [], PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(
          c,
          'SELECT * FROM runtime.usage_report_log',
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await c.query('RESET ROLE');
      }
    });
  });

  it('is granted to the dev login without INHERIT, so the login alone holds nothing', async () => {
    await inTx(async (c) => {
      const { rows } = await c.query<{ present: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') AS present",
      );
      if (!rows[0]?.present) return;
      const member = await c.query<{ inherit_option: boolean; set_option: boolean }>(
        `SELECT a.inherit_option, a.set_option FROM pg_auth_members a
           JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member
          WHERE r.rolname = 'platform_api_usage_report' AND m.rolname = 'magnet_platform_api'`,
      );
      expect(member.rows).toEqual([{ inherit_option: false, set_option: true }]);
      // No INHERIT: the login alone holds no privilege; it must SET ROLE inside a transaction.
      const priv = await c.query<Record<string, boolean>>(
        `SELECT has_function_privilege('magnet_platform_api', 'registry.count_accounts()', 'EXECUTE') AS fn,
                has_table_privilege('magnet_platform_api', 'runtime.usage_report_log', 'SELECT') AS tbl,
                pg_has_role('magnet_platform_api', 'platform_api_usage_report', 'SET') AS can_set`,
      );
      expect(priv.rows).toEqual([{ fn: false, tbl: false, can_set: true }]);
    });
  });

  it('claims one row per day: a second claim returns nothing', async () => {
    await inTx(async (c) => {
      await clearLog(c);
      await asReportRole(c, async () => {
        const first = await c.query(CLAIM);
        expect(first.rows).toHaveLength(1);
        const second = await c.query(CLAIM);
        expect(second.rows).toHaveLength(0);
        const rows = await c.query<{ outcome: string }>(
          'SELECT outcome FROM runtime.usage_report_log',
        );
        expect(rows.rows).toEqual([{ outcome: 'pending' }]);
      });
    });
  });

  it('refuses a second row for the same day and any row started within 20 hours', async () => {
    await inTx(async (c) => {
      await clearLog(c);
      await asReportRole(c, async () => {
        await c.query(
          "INSERT INTO runtime.usage_report_log (day, outcome) VALUES ('2030-01-01', 'ok')",
        );
        await expectDenied(
          c,
          "INSERT INTO runtime.usage_report_log (day, outcome) VALUES ('2030-01-01', 'pending')",
          [],
          PG_UNIQUE_VIOLATION,
        );
        // A row started an hour ago blocks the claim of the next day: the 20-hour guard.
        await c.query(
          "INSERT INTO runtime.usage_report_log (day, outcome, started_at) VALUES ('2030-01-02', 'ok', now() - interval '1 hour')",
        );
        expect((await c.query(CLAIM)).rows).toHaveLength(0);
      });
    });
  });

  it('lets two sessions claim at once and only one wins', async () => {
    const open = async (): Promise<pg.Client> => {
      const c = new pg.Client({ connectionString: dbUrl });
      await c.connect();
      await c.query('BEGIN');
      await c.query(ROLE);
      return c;
    };
    await inTx(clearLog);
    const [a, b] = await Promise.all([open(), open()]);
    try {
      const first = await a.query(CLAIM);
      // The second claim waits on the first one's unique key until it commits, then does nothing.
      const second = b.query(CLAIM);
      await a.query('COMMIT');
      expect(first.rows).toHaveLength(1);
      expect((await second).rows).toHaveLength(0);
      await b.query('COMMIT');
    } finally {
      await a.end();
      await b.end();
      const tidy = new pg.Client({ connectionString: dbUrl });
      await tidy.connect();
      try {
        await tidy.query('DELETE FROM runtime.usage_report_log');
      } finally {
        await tidy.end();
      }
    }
  });

  it('lets the role update the outcome columns but not day or started_at', async () => {
    await inTx(async (c) => {
      await clearLog(c);
      await asReportRole(c, async () => {
        const claim = await c.query<{ id: string }>(CLAIM);
        const id = claim.rows[0]?.id;
        await c.query(
          `UPDATE runtime.usage_report_log SET outcome = 'ok', reason = NULL, http_status = 204,
             host = 'example.test', finished_at = now(), accounts_total = 3,
             accounts_approved = 2, accounts_active_30d = 1 WHERE id = $1`,
          [id],
        );
        await expectDenied(
          c,
          "UPDATE runtime.usage_report_log SET day = '2031-01-01' WHERE id = $1",
          [id],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await expectDenied(
          c,
          'UPDATE runtime.usage_report_log SET started_at = now() WHERE id = $1',
          [id],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await expectDenied(
          c,
          'DELETE FROM runtime.usage_report_log WHERE id = $1',
          [id],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      });
    });
  });

  it('rejects values outside the column checks', async () => {
    await inTx(async (c) => {
      await clearLog(c);
      const CHECK_VIOLATION = '23514';
      await asReportRole(c, async () => {
        for (const sql of [
          "INSERT INTO runtime.usage_report_log (day, outcome) VALUES ('2030-02-01', 'maybe')",
          "INSERT INTO runtime.usage_report_log (day, outcome, http_status) VALUES ('2030-02-02', 'ok', 99)",
          "INSERT INTO runtime.usage_report_log (day, outcome, accounts_total) VALUES ('2030-02-03', 'ok', -1)",
          `INSERT INTO runtime.usage_report_log (day, outcome, reason) VALUES ('2030-02-04', 'ok', '${'x'.repeat(65)}')`,
        ]) {
          await expectDenied(c, sql, [], CHECK_VIOLATION);
        }
      });
    });
  });
});
