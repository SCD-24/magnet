import { z } from 'zod';

export const AGENT_BUDGET_MAX_VERSION = 2_147_483_647;

export const AGENT_BUDGET_MAX_TIMEZONE_LENGTH = 64;

export const AGENT_BUDGET_DEFAULT_TIMEZONE = 'UTC';

const IANA_SHAPE = /^[A-Za-z][A-Za-z0-9_+\-/]*$/;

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

const limit = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable();

const spent = z.number().int().min(0);

export function defaultBudgetLimit(fallback: number) {
  return z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(fallback),
  );
}

const effectiveLimits = z.object({
  daily_usd_micros: limit,
  monthly_usd_micros: limit,
});

export const AgentBudget = z.object({
  daily_usd_micros: limit,
  monthly_usd_micros: limit,
  source: z.enum(['agent', 'user_default', 'deployment_default', 'none']),
  effective: effectiveLimits,
  timezone,
  version: z.number().int().min(0).max(AGENT_BUDGET_MAX_VERSION),
  spent_today_usd_micros: spent,
  spent_month_usd_micros: spent,
  estimated_today_usd_micros: spent,
  estimated_month_usd_micros: spent,
  cost_complete: z.boolean(),
});
export type AgentBudget = z.infer<typeof AgentBudget>;

export const PutAgentBudget = z
  .object({
    daily_usd_micros: limit,
    monthly_usd_micros: limit,
    timezone,
    expected_version: z
      .number()
      .int()
      .min(0)
      .max(AGENT_BUDGET_MAX_VERSION - 1),
  })
  .strict();
export type PutAgentBudget = z.infer<typeof PutAgentBudget>;

export const AgentBudgetDefault = z.object({
  daily_usd_micros: limit,
  monthly_usd_micros: limit,
  version: z.number().int().min(0).max(AGENT_BUDGET_MAX_VERSION),
  saved: z.boolean(),
  deployment: effectiveLimits,
});
export type AgentBudgetDefault = z.infer<typeof AgentBudgetDefault>;

export const PutAgentBudgetDefault = z
  .object({
    daily_usd_micros: limit,
    monthly_usd_micros: limit,
    expected_version: z
      .number()
      .int()
      .min(0)
      .max(AGENT_BUDGET_MAX_VERSION - 1),
  })
  .strict();
export type PutAgentBudgetDefault = z.infer<typeof PutAgentBudgetDefault>;
