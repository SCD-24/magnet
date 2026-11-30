import { AGENT_BUDGET_DEFAULT_TIMEZONE } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import type pg from 'pg';
import { createRunningSpend } from './budget-running.js';
import type { BudgetSpendRow } from './budget-running.js';
import type { ActivityDeps, GenerateResult } from './step.js';

/** Temporal failure type when the agent's daily or monthly spend limit is reached. */
export const AGENT_BUDGET_EXCEEDED = WORKER_FAILURE_TYPES.agentBudgetExceeded;
/** Temporal failure type when a budget is set but a call could be neither priced nor estimated. */
export const AGENT_BUDGET_UNPRICED = WORKER_FAILURE_TYPES.agentBudgetUnpriced;

/**
 * The agent's budget limits and its spend so far today and this month in the budget's timezone,
 * from the one period-spend function the budget API also uses (migration 0049). The limits and
 * timezone are read with the spend (see budget-running.ts for when), so a PUT that changes them
 * applies at the next read. No budget row = no result row (the deployment default then applies,
 * see DEFAULT_SPEND_SQL). Estimated spend counts; unpriced calls add 0.
 */
const BUDGET_SPEND_SQL = `SELECT b.daily_usd_micros::text AS daily, b.monthly_usd_micros::text AS monthly,
    d.spent::text AS today, m.spent::text AS month
  FROM runtime.agent_budget b
  CROSS JOIN LATERAL usage.agent_period_spend(b.agent_id, 'day', b.timezone) d
  CROSS JOIN LATERAL usage.agent_period_spend(b.agent_id, 'month', b.timezone) m
  WHERE b.user_id = $1 AND b.agent_id = $2`;

/**
 * The recorded spend of an agent with no budget row, today and this month in the timezone of a
 * never-saved budget (`AGENT_BUDGET_DEFAULT_TIMEZONE`, UTC), for the deployment default budget.
 */
const DEFAULT_SPEND_SQL = `SELECT d.spent::text AS today, m.spent::text AS month
  FROM usage.agent_period_spend($1, 'day', $2) d
  CROSS JOIN usage.agent_period_spend($1, 'month', $2) m`;

/**
 * The user's own default budget (runtime.agent_budget_default, migration 0225) for their agents
 * with no budget row. No row = no user default; a row with both limits NULL = the user chose no
 * limit. Its spend is read with DEFAULT_SPEND_SQL (UTC).
 */
const USER_DEFAULT_SQL = `SELECT daily_usd_micros::text AS daily, monthly_usd_micros::text AS monthly
  FROM runtime.agent_budget_default
  WHERE user_id = $1`;

/** Model prices the worker can read from the gateway catalogue (USD per million tokens). */
export interface CatalogueModel {
  provider: string;
  model: string;
  pricing?: { inputPerMillion: number; outputPerMillion: number } | undefined;
}

/**
 * The deployment-level fail-safe budget of an agent with no budget row (#809), in micro-dollars;
 * 0 = no limit for that period. From AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS and
 * AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS (config.ts).
 */
export interface DefaultBudget {
  dailyUsdMicros: number;
  monthlyUsdMicros: number;
}

/** Where the per-step budget guard reads its collaborators from. */
export type BudgetDeps = Pick<ActivityDeps, 'pool' | 'model' | 'logger' | 'now' | 'defaultBudget'>;

/** Whose spend a guard holds to the limits; `taskId` is only logged. */
export type BudgetInput = Pick<RunAgentStepInput, 'userId' | 'agentId' | 'taskId'>;

/** A row read for the guard, marked when its limits are the user's or the deployment default. */
type GuardRow = BudgetSpendRow & { isDefault?: true; source?: 'user_default' };

/** A default limit as a row limit: null (none) for 0 or absent. */
function defaultLimit(micros: number | undefined): string | null {
  return micros === undefined || micros <= 0 ? null : String(micros);
}

/**
 * The default limits as row limits, or undefined when neither period has one (no default
 * budget: such an agent is unlimited).
 */
export function defaultLimits(
  budget: DefaultBudget | undefined,
): Pick<BudgetSpendRow, 'daily' | 'monthly'> | undefined {
  const daily = defaultLimit(budget?.dailyUsdMicros);
  const monthly = defaultLimit(budget?.monthlyUsdMicros);
  return daily === null && monthly === null ? undefined : { daily, monthly };
}

/** A model reply with its cost settled, or the failure to throw once its usage is recorded. */
export interface CostedReply {
  /** The reply, carrying a conservative cost estimate when the gateway could not price it. */
  reply: GenerateResult;
  /** Set when a budget applies and the reply could be neither priced nor estimated. */
  failure?: ApplicationFailure;
}

/** Budget enforcement for one runAgentStep attempt. */
export interface StepBudget {
  /**
   * Throw a non-retryable AgentBudgetExceeded when a daily or monthly limit is reached, counting
   * the spend already recorded plus `pendingMicros` (this step's calls not yet recorded).
   */
  check(pendingMicros: bigint): Promise<void>;
  /** Settle the cost of a gateway reply: keep a priced one, estimate or flag an unpriced one. */
  settle(reply: GenerateResult): Promise<CostedReply>;
}

/** The highest input and output price among the given models; undefined when none is priced. */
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

/**
 * Conservative micro-dollar cost of a call the catalogue could not price: its tokens at the
 * highest per-token input and output price of the serving provider's catalogue, or of all
 * providers when that provider lists no price. A price of P USD per million tokens is exactly P
 * micro-dollars per token. Cached tokens are billed as plain input.
 * @param models - the user's catalogue.
 * @param reply - the unpriced reply.
 * @returns whole micro-dollars (rounded up), or undefined when no price is known at all.
 */
export function estimateMicros(
  models: readonly CatalogueModel[],
  reply: Pick<GenerateResult, 'provider' | 'inputTokens' | 'outputTokens'>,
): bigint | undefined {
  const ofProvider = models.filter((m) => m.provider === reply.provider);
  const prices = highestPrices(ofProvider) ?? highestPrices(models);
  if (prices === undefined) return undefined;
  return BigInt(Math.ceil(reply.inputTokens * prices.input + reply.outputTokens * prices.output));
}

/** Throw the non-retryable budget failure for the first limit that `spent` has reached. */
function enforce(row: GuardRow, pending: bigint): void {
  const periods = [
    { period: 'daily', limit: row.daily, spent: row.today },
    { period: 'monthly', limit: row.monthly, spent: row.month },
  ];
  for (const { period, limit, spent } of periods) {
    const total = BigInt(spent) + pending;
    if (limit === null || total < BigInt(limit)) continue;
    // Micro-dollar amounts stay far below 2^53 and bigint cannot cross the Temporal boundary.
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

/** Load the model catalogue at most once; an unreachable gateway yields an empty catalogue. */
function catalogueLoader(
  deps: BudgetDeps,
  userId: string,
): () => Promise<readonly CatalogueModel[]> {
  let catalogue: Promise<readonly CatalogueModel[]> | undefined;
  return () => {
    catalogue ??= (async () => {
      try {
        return (await deps.model.listModels?.({ userId }))?.models ?? [];
      } catch {
        return [];
      }
    })();
    return catalogue;
  };
}

/** A default budget's limits with the agent's recorded spend in UTC; undefined when no limit. */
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

/**
 * Read the budget row and recorded spend. An agent with no budget row gets the user's default
 * budget (`source: 'user_default'`), else the deployment default limits (marked `isDefault`), with
 * its spend in UTC. A user default with both limits null, or no row and no deployment default, is
 * unlimited (undefined).
 */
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

/**
 * Price an unpriced reply of a limited agent: a conservative estimate, or the fail-closed failure.
 * Under the deployment default budget alone (`failClosed` false) a reply nothing can price is kept
 * as it is (adds 0), so a deployment on unpriced models is not stopped by a limit its owner never
 * set; the caller logs it.
 */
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

/** Log `budget.unpriced` at most once per step attempt for a reply kept unpriced. */
function unpricedWarning(deps: BudgetDeps, input: BudgetInput): (model: string) => void {
  let logged = false;
  return (model) => {
    if (logged) return;
    logged = true;
    const { taskId, agentId } = input;
    deps.logger?.warn({ taskId, agentId, model }, 'budget.unpriced');
  };
}

/**
 * Create the budget guard of one step attempt. Each `check` compares the recorded spend from the
 * shared period-spend function plus this step's unrecorded calls with the limits; the recorded
 * spend is read at the first check and refreshed as budget-running.ts describes (always near a
 * limit). An agent with no budget row is held to the deployment default budget
 * (`deps.defaultBudget`, UTC periods) when one is set, after the user's own default budget. The model catalogue is loaded at most once,
 * only when a reply needs an estimate.
 * @param deps - pool (row-level security keyed on the user), gateway client, logger, clock and
 *   the deployment default budget (absent = none).
 * @param input - the step input (user, agent, task).
 * @returns the guard.
 */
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
