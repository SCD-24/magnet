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
 * applies at the next read. No budget row = no result row = unlimited. Estimated spend counts;
 * unpriced calls add 0.
 */
const BUDGET_SPEND_SQL = `SELECT b.daily_usd_micros::text AS daily, b.monthly_usd_micros::text AS monthly,
    d.spent::text AS today, m.spent::text AS month
  FROM runtime.agent_budget b
  CROSS JOIN LATERAL usage.agent_period_spend(b.agent_id, 'day', b.timezone) d
  CROSS JOIN LATERAL usage.agent_period_spend(b.agent_id, 'month', b.timezone) m
  WHERE b.user_id = $1 AND b.agent_id = $2`;

/** Model prices the worker can read from the gateway catalogue (USD per million tokens). */
export interface CatalogueModel {
  provider: string;
  model: string;
  pricing?: { inputPerMillion: number; outputPerMillion: number } | undefined;
}

/** Where the per-step budget guard reads its collaborators from. */
export type BudgetDeps = Pick<ActivityDeps, 'pool' | 'model' | 'logger' | 'now'>;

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
function enforce(row: BudgetSpendRow, pending: bigint): void {
  const periods = [
    { period: 'daily', limit: row.daily, spent: row.today },
    { period: 'monthly', limit: row.monthly, spent: row.month },
  ];
  for (const { period, limit, spent } of periods) {
    const total = BigInt(spent) + pending;
    if (limit === null || total < BigInt(limit)) continue;
    // Micro-dollar amounts stay far below 2^53 and bigint cannot cross the Temporal boundary.
    const details = { period, limit: Number(limit), spent: Number(total) };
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

/** Read the budget row and recorded spend; undefined when the agent has no budget row. */
async function readSpend(
  deps: BudgetDeps,
  input: RunAgentStepInput,
): Promise<BudgetSpendRow | undefined> {
  const res = await withUserContext(deps.pool, input.userId, (c: pg.PoolClient) =>
    c.query<BudgetSpendRow>(BUDGET_SPEND_SQL, [input.userId, input.agentId]),
  );
  return res.rows[0];
}

/** Price an unpriced reply of a limited agent: a conservative estimate, or the fail-closed failure. */
async function estimated(
  reply: GenerateResult,
  models: () => Promise<readonly CatalogueModel[]>,
): Promise<CostedReply> {
  const micros = estimateMicros(await models(), reply);
  if (micros === undefined) {
    const message = `cannot price model ${reply.model}; budget cannot be enforced`;
    const details = { model: reply.model };
    return {
      reply,
      failure: ApplicationFailure.nonRetryable(message, AGENT_BUDGET_UNPRICED, details),
    };
  }
  return { reply: { ...reply, costUsdMicros: micros, pricingKnown: false, costEstimated: true } };
}

/**
 * Create the budget guard of one step attempt. Each `check` compares the recorded spend from the
 * shared period-spend function plus this step's unrecorded calls with the limits; the recorded
 * spend is read at the first check and refreshed as budget-running.ts describes (always near a
 * limit). The model catalogue is loaded at most once, only when a reply needs an estimate.
 * @param deps - pool (row-level security keyed on the user), gateway client, logger and clock.
 * @param input - the step input (user, agent, task).
 * @returns the guard.
 */
export function createStepBudget(deps: BudgetDeps, input: RunAgentStepInput): StepBudget {
  let limited = false;
  let loggedUnpriced = false;
  const models = catalogueLoader(deps, input.userId);
  const spend = createRunningSpend(() => readSpend(deps, input), deps.now ?? Date.now);
  return {
    async check(pendingMicros) {
      const row = await spend(pendingMicros);
      limited = row !== undefined && (row.daily !== null || row.monthly !== null);
      if (row !== undefined) enforce(row, pendingMicros);
    },
    async settle(reply) {
      if (reply.pricingKnown === true) return { reply };
      if (limited) return estimated(reply, models);
      if (!loggedUnpriced) {
        loggedUnpriced = true;
        const { taskId, agentId } = input;
        deps.logger?.warn({ taskId, agentId, model: reply.model }, 'budget.unpriced');
      }
      return { reply };
    },
  };
}
