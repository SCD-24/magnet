import type pg from 'pg';
import type { AccountCounts } from './usage-report.js';

const REPORT_ROLE_SQL = 'SET LOCAL ROLE platform_api_usage_report';
const TIMEOUT_SQL = "SET LOCAL statement_timeout = '5s'";

export const CLAIM_LOCK_SQL =
  "SELECT pg_advisory_xact_lock(hashtextextended('magnet.usage_report.claim', 0))";

export const CLAIM_SQL = `INSERT INTO runtime.usage_report_log (day, outcome)
  SELECT (now() AT TIME ZONE 'UTC')::date, 'pending'
  WHERE NOT EXISTS (
    SELECT 1 FROM runtime.usage_report_log WHERE started_at > now() - interval '20 hours')
  ON CONFLICT (day) DO NOTHING
  RETURNING id`;

const COUNT_SQL = 'SELECT total, approved, active_30d FROM registry.count_accounts()';

const FINISH_SQL = `UPDATE runtime.usage_report_log
  SET outcome = $2, reason = $3, http_status = $4, host = $5, finished_at = now(),
      accounts_total = $6, accounts_approved = $7, accounts_active_30d = $8
  WHERE id = $1`;

export interface FinishedReport {
  outcome: 'ok' | 'http_error' | 'timeout' | 'network_error' | 'count_error' | 'bad_counts';
  reason: string | null;
  httpStatus: number | null;
  host: string | null;
  counts: AccountCounts | null;
}

async function asReportRole<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(REPORT_ROLE_SQL);
    await client.query(TIMEOUT_SQL);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function claimUsageReportDay(pool: pg.Pool): Promise<number | undefined> {
  const { rows } = await asReportRole(pool, async (c) => {
    await c.query(CLAIM_LOCK_SQL);
    return c.query<{ id: string }>(CLAIM_SQL);
  });
  const id = rows[0]?.id;
  return id === undefined ? undefined : Number(id);
}

export async function readAccountCounts(pool: pg.Pool): Promise<AccountCounts> {
  const { rows } = await asReportRole(pool, (c) => c.query<AccountCounts>(COUNT_SQL));
  const row = rows[0];
  if (row === undefined) throw new Error('count_accounts returned no row');
  return { total: row.total, approved: row.approved, active_30d: row.active_30d };
}

export async function finishUsageReport(
  pool: pg.Pool,
  id: number,
  done: FinishedReport,
): Promise<void> {
  const { counts } = done;
  await asReportRole(pool, (c) =>
    c.query(FINISH_SQL, [
      id,
      done.outcome,
      done.reason,
      done.httpStatus,
      done.host,
      counts?.total ?? null,
      counts?.approved ?? null,
      counts?.active_30d ?? null,
    ]),
  );
}
