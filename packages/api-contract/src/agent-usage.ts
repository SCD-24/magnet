import { z } from 'zod';
import { Zod3DatetimeOffset } from './errors.js';

/** Default usage window when `from` is omitted, in days before `to`. */
export const AGENT_USAGE_DEFAULT_DAYS = 30;
/** Widest usage window GET /v1/agents/{id}/usage accepts, in days. */
export const AGENT_USAGE_MAX_DAYS = 93;

const timestamp = Zod3DatetimeOffset;

/**
 * Query of GET /v1/agents/{id}/usage. The window is half-open, `[from, to)`. `to` defaults to now
 * and `from` to {@link AGENT_USAGE_DEFAULT_DAYS} days before `to`; the window must be positive and
 * at most {@link AGENT_USAGE_MAX_DAYS} days (checked by the server, which knows `now`).
 */
export const AgentUsageQuery = z
  .object({ from: timestamp.optional(), to: timestamp.optional() })
  .strict();
/** Inferred type of {@link AgentUsageQuery}. */
export type AgentUsageQuery = z.infer<typeof AgentUsageQuery>;

const count = z.number().int().min(0);

/** Usage figures shared by the totals and every per-model row. */
const usageFields = {
  calls: count,
  input_tokens: count,
  output_tokens: count,
  cache_read_tokens: count,
  cache_write_tokens: count,
  /** Cost in micro-dollars (USD x 1e6); a floor when `cost_complete` is false. */
  cost_usd_micros: count,
  /** True when catalogue pricing was known for every call counted; false means a floor. */
  cost_complete: z.boolean(),
};

/**
 * Usage of one (provider, model) pair within the window. `provider` is empty when the event did
 * not record one.
 */
export const AgentUsageModel = z.object({
  provider: z.string(),
  model: z.string(),
  ...usageFields,
});
/** Inferred type of {@link AgentUsageModel}. */
export type AgentUsageModel = z.infer<typeof AgentUsageModel>;

/** Usage totals across all models. */
export const AgentUsageTotals = z.object(usageFields);
/** Inferred type of {@link AgentUsageTotals}. */
export type AgentUsageTotals = z.infer<typeof AgentUsageTotals>;

/**
 * Per-agent usage as GET /v1/agents/{id}/usage returns it: tokens and cost aggregated from the
 * agent's step.model_call events in `[from, to)`. `by_model` has one row per (provider, model),
 * ordered by provider then model, and is empty (with zero totals and `cost_complete` true) when the agent made no calls.
 */
export const AgentUsage = z.object({
  agent_id: z.string().min(1),
  from: timestamp,
  to: timestamp,
  totals: AgentUsageTotals,
  by_model: z.array(AgentUsageModel),
});
/** Inferred type of {@link AgentUsage}. */
export type AgentUsage = z.infer<typeof AgentUsage>;
