import { ApplicationFailure } from '@temporalio/activity';
import { SPAWN_SUBAGENT_TOOL_NAME, SPAWN_SUBAGENT_TOOL_REF } from '@magnet/runtime-contracts';
import { isPlanTool } from '../plan/executor.js';
import { REVIEW_ACTION } from '../plan/review.js';
import { AGENT_BUDGET_EXCEEDED, AGENT_BUDGET_UNPRICED, type StepBudget } from './budget.js';
import type { ToolContext, ToolUseBlock } from './tools.js';

/** Text of the error result a spawn gets when the parent agent's budget is exhausted. */
export const SPAWN_BUDGET_EXHAUSTED_TEXT =
  'budget_exhausted: this agent has used its spending budget, so no sub-agent can be started';

/** The cost probed against the budget: none, so only an already exhausted budget refuses. */
const NO_COST = 0n;

/**
 * Whether a tool use starts a sub-agent: an offered spawn_subagent, or an offered plan `review`,
 * which ends as the spawn call of its reviewer.
 */
function isSpawnUse(ctx: ToolContext, use: ToolUseBlock): boolean {
  const tool = ctx.tools.find((t) => t.modelName === use.name);
  if (tool === undefined) return false;
  if (tool.toolRef === SPAWN_SUBAGENT_TOOL_REF) return use.name === SPAWN_SUBAGENT_TOOL_NAME;
  return isPlanTool(tool.toolRef) && tool.action === REVIEW_ACTION;
}

/**
 * Refuse spawns for this round when the parent agent's budget is exhausted. A spawn_subagent use
 * and a plan `review` use both count as spawns. Sub-agents run under the parent's agent id, so the
 * same check covers them. No budget row means unlimited and passes.
 */
export async function checkSpawnBudget(
  ctx: ToolContext,
  uses: ToolUseBlock[],
  budget: StepBudget,
): Promise<void> {
  delete ctx.spawnRefusal;
  if (!uses.some((u) => isSpawnUse(ctx, u))) return;
  try {
    await budget.check(NO_COST);
  } catch (err) {
    const exhausted =
      err instanceof ApplicationFailure &&
      (err.type === AGENT_BUDGET_EXCEEDED || err.type === AGENT_BUDGET_UNPRICED);
    if (!exhausted) throw err;
    ctx.spawnRefusal = SPAWN_BUDGET_EXHAUSTED_TEXT;
  }
}
