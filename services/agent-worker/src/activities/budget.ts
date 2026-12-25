import { AGENT_BUDGET_DEFAULT_TIMEZONE } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import type pg from 'pg';
import { createRunningSpend } from './budget-running.js';
import type { BudgetSpendRow } from './budget-running.js';
import type { ActivityDeps, GenerateResult } from './step.js';

export const AGENT_BUDGET_EXCEEDED = WORKER_FAILURE_TYPES.agentBudgetExceeded;
export const AGENT_BUDGET_UNPRICED = WORKER_FAILURE_TYPES.agentBudgetUnpriced;

const BUDGET_SPEND_SQL = `SELECT b.daily_usd_micros::text AS daily, b.monthly_usd_micros::text AS monthly,
    d.spent::text AS today, m.spent::text AS month
  FROM runtime.agent_budget b
  CROSS JOIN LATERAL usage.agent_period_spend(b.agent_id, 'day', b.timezone) d
  CROSS JOIN LATERAL usage.agent_period_spend(b.agent_id, 'month', b.timezone) m
  WHERE b.user_id = $1 AND b.agent_id = $2`;

const DEFAULT_SPEND_SQL = `SELECT d.spent::text AS today, m.spent::text AS month
  FROM usage.agent_period_spend($1, 'day', $2) d
  CROSS JOIN usage.agent_period_spend($1, 'month', $2) m`;

const USER_DEFAULT_SQL = `SELECT daily_usd_micros::text AS daily, monthly_usd_micros::text AS monthly
  FROM runtime.agent_budget_default
  WHERE user_id = $1`;

export interface CatalogueModel {
  provider: string;
  model: string;
  pricing?: { inputPerMillion: number; outputPerMillion: number } | undefined;
}

export interface DefaultBudget {
  dailyUsdMicros: number;
  monthlyUsdMicros: number;
}

export type BudgetDeps = Pick<ActivityDeps, 'pool' | 'model' | 'logger' | 'now' | 'defaultBudget'>;

export type BudgetInput = Pick<RunAgentStepInput, 'userId' | 'agentId' | 'taskId'>;

type GuardRow = BudgetSpendRow & { isDefault?: true; source?: 'user_default' };

function defaultLimit(micros: number | undefined): string | null {
  return micros === undefined || micros <= 0 ? null : String(micros);
}

export function defaultLimits(
  budget: DefaultBudget | undefined,
): Pick<BudgetSpendRow, 'daily' | 'monthly'> | undefined {
  const daily = defaultLimit(budget?.dailyUsdMicros);
  const monthly = defaultLimit(budget?.monthlyUsdMicros);
  return daily === null && monthly === null ? undefined : { daily, monthly };
}

export interface CostedReply {
  reply: GenerateResult;
  failure?: ApplicationFailure;
}

export interface StepBudget {
  check(pendingMicros: bigint): Promise<void>;
  settle(reply: GenerateResult): Promise<CostedReply>;
}

function highestPrices(
  models: readonly CatalogueModel[],
): { input: number; output: number } | undefined {
  let found: { input: number; output: number } | undefined;
  for (const { pricing } of models) {
    if (pricing === undefined) continue;
    const { inputPerMillion: input, outputPerMillion: output } = pricing;
    if (!Number.isFinite(input) || !Number.isFinite(output)) continue;
    found = {
      input: Math.max(found?.input ?? 0, input),
      output: Math.max(found?.output ?? 0, output),
    };
  }
  return found;
}

export function estimateMicros(
  models: readonly CatalogueModel[],
  reply: Pick<GenerateResult, 'provider' | 'inputTokens' | 'outputTokens'>,
): bigint | undefined {
  const ofProvider = models.filter((m) => m.provider === reply.provider);
  const prices = highestPrices(ofProvider) ?? highestPrices(models);
  if (prices === undefined) return undefined;
  return BigInt(Math.ceil(reply.inputTokens * prices.input + reply.outputTokens * prices.output));
}

function enforce(row: GuardRow, pending: bigint): void {
  const periods = [
    { period: 'daily', limit: row.daily, spent: row.today },
    { period: 'monthly', limit: row.monthly, spent: row.month },
  ];
  for (const { period, limit, spent } of periods) {
    const total = BigInt(spent) + pending;
    if (limit === null || total < BigInt(limit)) continue;
    const details = {
      period,
      limit: Number(limit),
      spent: Number(total),
      ...(row.isDefault === true && { defaultBudget: true }),
      ...(row.source === 'user_default' && { source: 'user_default' }),
    };
    throw ApplicationFailure.nonRetryable('agent budget exceeded', AGENT_BUDGET_EXCEEDED, details);
  }
}

function catalogueLoader(
  deps: BudgetDeps,
  userId: string,
): () => Promise<readonly CatalogueModel[]> {
  let catalogue: Promise<readonly CatalogueModel[]> | undefined;
  return () => {
    if (catalogue !== undefined) return catalogue;
    const loading = (async () => (await deps.model.listModels?.({ userId }))?.models ?? [])();
    const stored = loading.catch((err: unknown): readonly CatalogueModel[] => {
      if (catalogue === stored) catalogue = undefined;
      deps.logger?.warn(
        { error: err instanceof Error ? err.message : String(err) },
        'budget.catalogue_load_failed',
      );
      return [];
    });
    catalogue = stored;
    return stored;
  };
}

async function defaultRow(
  c: pg.PoolClient,
  agentId: string,
  limits: Pick<BudgetSpendRow, 'daily' | 'monthly'> | undefined,
  mark: Pick<GuardRow, 'isDefault' | 'source'>,
): Promise<GuardRow | undefined> {
  if (limits === undefined || (limits.daily === null && limits.monthly === null)) return undefined;
  const spend = await c.query<Pick<BudgetSpendRow, 'today' | 'month'>>(DEFAULT_SPEND_SQL, [
    agentId,
    AGENT_BUDGET_DEFAULT_TIMEZONE,
  ]);
  const { today, month } = spend.rows[0] ?? { today: '0', month: '0' };
  return { daily: limits.daily, monthly: limits.monthly, today, month, ...mark };
}

async function readSpend(deps: BudgetDeps, input: BudgetInput): Promise<GuardRow | undefined> {
  const fallback = defaultLimits(deps.defaultBudget);
  return withUserContext(deps.pool, input.userId, async (c: pg.PoolClient) => {
    const saved = await c.query<BudgetSpendRow>(BUDGET_SPEND_SQL, [input.userId, input.agentId]);
    if (saved.rows[0] !== undefined) return saved.rows[0];
    const own = await c.query<Pick<BudgetSpendRow, 'daily' | 'monthly'>>(USER_DEFAULT_SQL, [
      input.userId,
    ]);
    if (own.rows[0] !== undefined) {
      return defaultRow(c, input.agentId, own.rows[0], { source: 'user_default' });
    }
    return defaultRow(c, input.agentId, fallback, { isDefault: true });
  });
}

async function estimated(
  reply: GenerateResult,
  models: () => Promise<readonly CatalogueModel[]>,
  failClosed: boolean,
): Promise<CostedReply | undefined> {
  const micros = estimateMicros(await models(), reply);
  if (micros === undefined) {
    if (!failClosed) return undefined;
    const message = `cannot price model ${reply.model}; budget cannot be enforced`;
    const details = { model: reply.model };
    return {
      reply,
      failure: ApplicationFailure.nonRetryable(message, AGENT_BUDGET_UNPRICED, details),
    };
  }
  return { reply: { ...reply, costUsdMicros: micros, pricingKnown: false, costEstimated: true } };
}

function unpricedWarning(deps: BudgetDeps, input: BudgetInput): (model: string) => void {
  let logged = false;
  return (model) => {
    if (logged) return;
    logged = true;
    const { taskId, agentId } = input;
    deps.logger?.warn({ taskId, agentId, model }, 'budget.unpriced');
  };
}

export function createStepBudget(deps: BudgetDeps, input: BudgetInput): StepBudget {
  let limited = false;
  let byDefault = false;
  const warnUnpriced = unpricedWarning(deps, input);
  const models = catalogueLoader(deps, input.userId);
  const spend = createRunningSpend(() => readSpend(deps, input), deps.now ?? Date.now);
  return {
    async check(pendingMicros) {
      const row: GuardRow | undefined = await spend(pendingMicros);
      limited = row !== undefined && (row.daily !== null || row.monthly !== null);
      byDefault = row?.isDefault === true || row?.source === 'user_default';
      if (row !== undefined) enforce(row, pendingMicros);
    },
    async settle(reply) {
      if (reply.pricingKnown === true) return { reply };
      const costed = limited ? await estimated(reply, models, !byDefault) : undefined;
      if (costed !== undefined) return costed;
      warnUnpriced(reply.model);
      return { reply };
    },
  };
}
