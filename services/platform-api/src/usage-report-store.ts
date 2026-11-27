/**
 * Database side of the usage report (#977 F2b, migration 0248). Every function runs in its own
 * short transaction as `platform_api_usage_report` and holds a pool client only for that
 * transaction, never while the report is posted. The role can run `registry.count_accounts()` and
 * touch `runtime.usage_report_log`, and nothing else. A failure is thrown as it is; the callers
 * log only the Postgres error `code`, never the message.
 */
import type pg from 'pg';
import type { AccountCounts } from './usage-report.js';

const REPORT_ROLE_SQL = 'SET LOCAL ROLE platform_api_usage_report';
/** A stuck database must not pin a connection (R11). */
const TIMEOUT_SQL = "SET LOCAL statement_timeout = '5s'";

/**
 * Serialises every claim, across replicas, for the length of the claim transaction. Under READ
 * COMMITTED the unique `day` alone cannot stop two claims that straddle UTC midnight: they insert
 * different days, so neither conflicts, and neither sees the other's uncommitted row in the
 * 20-hour check. With this lock first, the INSERT below takes its snapshot only after the earlier
 * claim has committed, so it sees that row. Released at COMMIT or ROLLBACK; it never spans the POST.
 */
export const CLAIM_LOCK_SQL =
  "SELECT pg_advisory_xact_lock(hashtextextended('magnet.usage_report.claim', 0))";

/**
 * One row for the UTC day (today, in production), unless any row started in the last 20 hours (two
 * sends an hour apart across midnight). The unique `day` makes the claim atomic across replicas and
 * restarts; {@link CLAIM_LOCK_SQL} makes the 20-hour check see a claim that is committing at the
 * same time.
 */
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

/** What a finished attempt writes into its row. Nothing else is ever stored. */
export interface FinishedReport {
  outcome: 'ok' | 'http_error' | 'timeout' | 'network_error' | 'count_error' | 'bad_counts';
  /** A short code, never provider text. */
  reason: string | null;
  httpStatus: number | null;
  /** The receiver host only, never the URL. */
  host: string | null;
  counts: AccountCounts | null;
}

/**
 * Run `fn` in a transaction as the report role with a statement timeout. Rolled back on error.
 * @param pool - pool of platform-api.
 * @param fn - the queries, on the one client.
 */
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

/**
 * Claim today's report: a `pending` row for the UTC day.
 * @param pool - pool of platform-api.
 * @returns the id of the new row, or undefined when the day is already claimed.
 */
export async function claimUsageReportDay(pool: pg.Pool): Promise<number | undefined> {
  const { rows } = await asReportRole(pool, async (c) => {
    await c.query(CLAIM_LOCK_SQL);
    return c.query<{ id: string }>(CLAIM_SQL);
  });
  const id = rows[0]?.id;
  return id === undefined ? undefined : Number(id);
}

/**
 * Read the three account counts through `registry.count_accounts()`.
 * @param pool - pool of platform-api.
 */
export async function readAccountCounts(pool: pg.Pool): Promise<AccountCounts> {
  const { rows } = await asReportRole(pool, (c) => c.query<AccountCounts>(COUNT_SQL));
  const row = rows[0];
  if (row === undefined) throw new Error('count_accounts returned no row');
  return { total: row.total, approved: row.approved, active_30d: row.active_30d };
}

/**
 * Record how the claimed attempt ended. A row never finished stays `pending`, which still counts
 * as the day's attempt.
 * @param pool - pool of platform-api.
 * @param id - the row {@link claimUsageReportDay} returned.
 * @param done - outcome, code, status, host and counts.
 */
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
