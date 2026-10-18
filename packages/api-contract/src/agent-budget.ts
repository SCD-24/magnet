import { z } from 'zod';

/** Largest `expected_version` a client may send; the budget version is a Postgres int4. */
export const AGENT_BUDGET_MAX_VERSION = 2_147_483_647;

/** Longest timezone name accepted. */
export const AGENT_BUDGET_MAX_TIMEZONE_LENGTH = 64;

/** Timezone of a budget that was never saved: "today" and "this month" are UTC. */
export const AGENT_BUDGET_DEFAULT_TIMEZONE = 'UTC';

/** Shape of an IANA zone name (`Europe/Berlin`, `UTC`, `Etc/GMT+5`); no offsets or POSIX strings. */
const IANA_SHAPE = /^[A-Za-z][A-Za-z0-9_+\-/]*$/;

/**
 * Whether `zone` is a timezone the runtime knows by its IANA name.
 * @param zone - candidate zone name.
 */
export function isIanaTimeZone(zone: string): boolean {
  if (!IANA_SHAPE.test(zone)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const timezone = z
  .string()
  .min(1)
  .max(AGENT_BUDGET_MAX_TIMEZONE_LENGTH)
  .refine(isIanaTimeZone, { message: 'not an IANA timezone' });

/** A limit in micro-dollars (USD x 1e6): a positive safe integer, or null for no limit. */
const limit = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable();

const spent = z.number().int().min(0);

/**
 * An agent's spend budget as `GET /v1/agents/{id}/budget` returns it. A null limit means
 * unlimited; an agent that never saved a budget reads as both limits null, `UTC` and version 0.
 * The spent amounts sum the agent's `step.model_call` costs since the start of today and of this
 * month in `timezone`.
 */
export const AgentBudget = z.object({
  /** Daily limit in micro-dollars; null = unlimited. */
  daily_usd_micros: limit,
  /** Monthly limit in micro-dollars; null = unlimited. */
  monthly_usd_micros: limit,
  /** IANA zone that defines the day and month boundaries. */
  timezone,
  /** Optimistic-concurrency version; 0 while the budget was never saved. */
  version: z.number().int().min(0).max(AGENT_BUDGET_MAX_VERSION),
  /** Spend since local midnight in `timezone`, micro-dollars. */
  spent_today_usd_micros: spent,
  /** Spend since the first of the month in `timezone`, micro-dollars. */
  spent_month_usd_micros: spent,
  /** Part of `spent_today_usd_micros` that came from estimated (not provider-priced) call costs. */
  estimated_today_usd_micros: spent,
  /** Part of `spent_month_usd_micros` that came from estimated call costs. */
  estimated_month_usd_micros: spent,
  /** False when some call this month was unpriced or estimated: spent amounts are floors or partly estimates. */
  cost_complete: z.boolean(),
});
/** Inferred type of {@link AgentBudget}. */
export type AgentBudget = z.infer<typeof AgentBudget>;

/** Body of `PUT /v1/agents/{id}/budget`. */
export const PutAgentBudget = z
  .object({
    daily_usd_micros: limit,
    monthly_usd_micros: limit,
    timezone,
    /** The `version` the client saw (0 when never saved); a stale one is refused with 409. */
    expected_version: z
      .number()
      .int()
      .min(0)
      .max(AGENT_BUDGET_MAX_VERSION - 1),
  })
  .strict();
/** Inferred type of {@link PutAgentBudget}. */
export type PutAgentBudget = z.infer<typeof PutAgentBudget>;
