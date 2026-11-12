import { ApplicationFailure } from '@temporalio/activity';
import { SPAWN_SUBAGENT_TOOL_NAME, SPAWN_SUBAGENT_TOOL_REF } from '@magnet/runtime-contracts';
import { AGENT_BUDGET_EXCEEDED, AGENT_BUDGET_UNPRICED, type StepBudget } from './budget.js';
import type { ToolContext, ToolUseBlock } from './tools.js';

/** Text of the error result a spawn gets when the parent agent's budget is exhausted. */
export const SPAWN_BUDGET_EXHAUSTED_TEXT =
  'budget_exhausted: this agent has used its spending budget, so no sub-agent can be started';

/** The cost probed against the budget: none, so only an already exhausted budget refuses. */
const NO_COST = 0n;

/**
 * Refuse spawns for this round when the parent agent's budget is exhausted. Sub-agents run under the
 * parent's agent id, so the same check covers them. No budget row means unlimited and passes.
 */
export async function checkSpawnBudget(
  ctx: ToolContext,
  uses: ToolUseBlock[],
  budget: StepBudget,
): Promise<void> {
  delete ctx.spawnRefusal;
  const offered = ctx.tools.some((t) => t.toolRef === SPAWN_SUBAGENT_TOOL_REF);
  if (!offered || !uses.some((u) => u.name === SPAWN_SUBAGENT_TOOL_NAME)) return;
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
