import { z } from 'zod';
import { Zod3DatetimeOffset } from './errors.js';

export const AGENT_USAGE_DEFAULT_DAYS = 30;
export const AGENT_USAGE_MAX_DAYS = 93;

const timestamp = Zod3DatetimeOffset;

export const AgentUsageQuery = z
  .object({ from: timestamp.optional(), to: timestamp.optional() })
  .strict();
export type AgentUsageQuery = z.infer<typeof AgentUsageQuery>;

const count = z.number().int().min(0);

const usageFields = {
  calls: count,
  input_tokens: count,
  output_tokens: count,
  cache_read_tokens: count,
  cache_write_tokens: count,
  cost_usd_micros: count,
  cost_complete: z.boolean(),
};

export const AgentUsageModel = z.object({
  provider: z.string(),
  model: z.string(),
  ...usageFields,
});
export type AgentUsageModel = z.infer<typeof AgentUsageModel>;

export const AgentUsageTotals = z.object(usageFields);
export type AgentUsageTotals = z.infer<typeof AgentUsageTotals>;

export const AgentUsage = z.object({
  agent_id: z.string().min(1),
  from: timestamp,
  to: timestamp,
  totals: AgentUsageTotals,
  by_model: z.array(AgentUsageModel),
});
export type AgentUsage = z.infer<typeof AgentUsage>;
