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
  .refine(isIanaTimeZone, { error: 'not an IANA timezone' });

/** A limit in micro-dollars (USD x 1e6): a positive safe integer, or null for no limit. */
const limit = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable();

const spent = z.number().int().min(0);

/**
 * A deployment default budget limit read from the environment, in micro-dollars: empty or unset
 * = `fallback`, 0 = none (opt-out), otherwise a positive safe integer.
 * @param fallback - limit used when the variable is empty or unset.
 */
export function defaultBudgetLimit(fallback: number) {
  return z.preprocess(
    // Empty (as `.env` and Compose pass an unset value) means the default, not 0.
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(fallback),
  );
}

/** The limits that apply to an agent right now; null = no limit for that period. */
const effectiveLimits = z.object({
  /** Daily limit in micro-dollars; null = unlimited. */
  daily_usd_micros: limit,
  /** Monthly limit in micro-dollars; null = unlimited. */
  monthly_usd_micros: limit,
});

/**
 * An agent's spend budget as `GET /v1/agents/{id}/budget` returns it. The top-level
 * `daily_usd_micros` / `monthly_usd_micros` are the agent's OWN saved limits (null = that period
 * has no own limit, or none was saved); they do NOT say what is enforced. Read `effective` and
 * `source` for that: an agent that never saved a budget reads own limits null, `UTC` and
 * version 0, with `source` `user_default` or `deployment_default` and the default limits in
 * `effective`. Only `effective` null (source `agent` or `none`) means unlimited. The spent amounts sum the agent's `step.model_call` costs since the start of today and of this
 * month in `timezone`.
 */
export const AgentBudget = z.object({
  /** The agent's own daily limit in micro-dollars; null = none saved (see `effective` for what applies). */
  daily_usd_micros: limit,
  /** The agent's own monthly limit in micro-dollars; null = none saved (see `effective` for what applies). */
  monthly_usd_micros: limit,
  /** Where the limits in force come from: the agent's own row, a default, or none. */
  source: z.enum(['agent', 'user_default', 'deployment_default', 'none']),
  /** The limits in force for the agent (its own, else a default); null = no limit. */
  effective: effectiveLimits,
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

/**
 * The caller's default budget as `GET /v1/me/agent-budget-default` returns it: the limits a new agent
 * of theirs starts under. A null limit means unlimited; a default never saved reads as version 0
 * and `saved: false`. `deployment` is the operator's fail-safe default (null = off) that applies
 * when the caller has no saved default.
 */
export const AgentBudgetDefault = z.object({
  /** Daily limit in micro-dollars; null = unlimited. */
  daily_usd_micros: limit,
  /** Monthly limit in micro-dollars; null = unlimited. */
  monthly_usd_micros: limit,
  /** Optimistic-concurrency version; 0 while the default was never saved. */
  version: z.number().int().min(0).max(AGENT_BUDGET_MAX_VERSION),
  /** Whether the caller saved a default; false = the deployment default applies. */
  saved: z.boolean(),
  /** The deployment default limits; null = no default for that period. */
  deployment: effectiveLimits,
});
/** Inferred type of {@link AgentBudgetDefault}. */
export type AgentBudgetDefault = z.infer<typeof AgentBudgetDefault>;

/** Body of `PUT /v1/me/agent-budget-default`. */
export const PutAgentBudgetDefault = z
  .object({
    daily_usd_micros: limit,
    monthly_usd_micros: limit,
    /** The `version` the client saw (0 when never saved); a stale one is refused with 409. */
    expected_version: z
      .number()
      .int()
      .min(0)
      .max(AGENT_BUDGET_MAX_VERSION - 1),
  })
  .strict();
/** Inferred type of {@link PutAgentBudgetDefault}. */
export type PutAgentBudgetDefault = z.infer<typeof PutAgentBudgetDefault>;
