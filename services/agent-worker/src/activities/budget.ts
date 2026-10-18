import { withUserContext } from '@magnet/db';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import type pg from 'pg';

/** Temporal failure type when the agent's daily or monthly spend limit is reached. */
export const AGENT_BUDGET_EXCEEDED = 'AgentBudgetExceeded';

/**
 * The agent's budget limits and its step.model_call spend since the start of today and of this
 * month in the budget's timezone, in one round trip. No budget row = no result row = unlimited.
 * Unpriced calls carry no costUsdMicros and add 0.
 */
const BUDGET_SPEND_SQL = `WITH b AS (
    SELECT daily_usd_micros, monthly_usd_micros,
      date_trunc('day', now() AT TIME ZONE timezone) AT TIME ZONE timezone AS day_start,
      date_trunc('month', now() AT TIME ZONE timezone) AT TIME ZONE timezone AS month_start
    FROM runtime.agent_budget WHERE user_id = $1 AND agent_id = $2)
  SELECT b.daily_usd_micros::text AS daily, b.monthly_usd_micros::text AS monthly,
    s.today::text AS today, s.month::text AS month
  FROM b CROSS JOIN LATERAL (
    SELECT coalesce(sum((e.payload->>'costUsdMicros')::bigint)
        FILTER (WHERE e.occurred_at >= b.day_start), 0) AS today,
      coalesce(sum((e.payload->>'costUsdMicros')::bigint), 0) AS month
    FROM event_log.event e
    WHERE e.user_id = $1 AND e.agent_id = $2 AND e.type = 'step.model_call'
      AND e.occurred_at >= b.month_start) s`;

interface BudgetSpendRow {
  daily: string | null;
  monthly: string | null;
  today: string;
  month: string;
}

/**
 * Throw a non-retryable AgentBudgetExceeded when a daily or monthly limit is already reached.
 * @param pool - the worker's pool; the query runs under the user's row-level security.
 * @param input - the step input (user and agent).
 */
export async function enforceBudget(pool: pg.Pool, input: RunAgentStepInput): Promise<void> {
  const res = await withUserContext(pool, input.userId, (c) =>
    c.query<BudgetSpendRow>(BUDGET_SPEND_SQL, [input.userId, input.agentId]),
  );
  const row = res.rows[0];
  if (row === undefined) return;
  const periods = [
    { period: 'daily', limit: row.daily, spent: row.today },
    { period: 'monthly', limit: row.monthly, spent: row.month },
  ];
  for (const { period, limit, spent } of periods) {
    if (limit === null || BigInt(spent) < BigInt(limit)) continue;
    // Micro-dollar amounts stay far below 2^53 and bigint cannot cross the Temporal boundary.
    const details = { period, limit: Number(limit), spent: Number(spent) };
    throw ApplicationFailure.nonRetryable('agent budget exceeded', AGENT_BUDGET_EXCEEDED, details);
  }
}
