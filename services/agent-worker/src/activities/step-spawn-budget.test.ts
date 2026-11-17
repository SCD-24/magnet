import { ApplicationFailure } from '@temporalio/activity';
import { describe, expect, it, vi } from 'vitest';
import type { AgentTool } from '@magnet/runtime-contracts';
import { AGENT_BUDGET_EXCEEDED, type StepBudget } from './budget.js';
import { checkSpawnBudget, SPAWN_BUDGET_EXHAUSTED_TEXT } from './step-spawn-budget.js';
import type { ToolContext, ToolUseBlock } from './tools.js';

const planTool = (action: string): AgentTool => ({
  modelName: `plan__${action}`,
  toolRef: `plan@1:${action}`,
  toolId: 'plan',
  version: 1,
  action,
  description: action,
  inputSchema: { type: 'object' },
  destination: 'internal:plan',
  credentialHandle: 'cred',
});
const spawnTool: AgentTool = {
  ...planTool('spawn_subagent'),
  modelName: 'spawn_subagent',
  toolRef: 'magnet.spawn_subagent',
  toolId: 'magnet',
  version: 0,
  destination: 'internal:spawn',
};
const tools = [planTool('review'), planTool('show'), spawnTool];

const use = (id: string, name: string): ToolUseBlock => ({ type: 'tool_use', id, name, input: {} });

/** A budget whose probe passes, or fails as an exhausted budget. */
function budget(exhausted: boolean): StepBudget & { check: ReturnType<typeof vi.fn> } {
  const failure = ApplicationFailure.nonRetryable('over', AGENT_BUDGET_EXCEEDED);
  const check = exhausted
    ? vi.fn().mockRejectedValue(failure)
    : vi.fn().mockResolvedValue(undefined);
  return { check, settle: vi.fn() };
}

/** The spawn refusal a round of `names` gets under the budget. */
async function refusalFor(names: string[], exhausted: boolean): Promise<string | undefined> {
  const ctx = { tools, spawnRefusal: 'stale' } as unknown as ToolContext;
  await checkSpawnBudget(
    ctx,
    names.map((n, i) => use(`u${i}`, n)),
    budget(exhausted),
  );
  return ctx.spawnRefusal;
}

describe('checkSpawnBudget', () => {
  it('refuses a round with only plan__review when the budget is exhausted', async () => {
    expect(await refusalFor(['plan__review'], true)).toBe(SPAWN_BUDGET_EXHAUSTED_TEXT);
  });

  it('refuses a round mixing spawn_subagent and plan__review', async () => {
    const names = ['spawn_subagent', 'plan__review'];
    expect(await refusalFor(names, true)).toBe(SPAWN_BUDGET_EXHAUSTED_TEXT);
  });

  it('does not refuse plan__review within budget', async () => {
    expect(await refusalFor(['plan__review'], false)).toBeUndefined();
  });

  it('does not count other plan actions as spawns', async () => {
    const b = budget(true);
    const ctx = { tools, spawnRefusal: 'stale' } as unknown as ToolContext;
    await checkSpawnBudget(ctx, [use('u0', 'plan__show')], b);
    expect(ctx.spawnRefusal).toBeUndefined();
    expect(b.check).not.toHaveBeenCalled();
  });

  it('does not count plan__review when no plan review tool is offered', async () => {
    const b = budget(true);
    const ctx = { tools: [spawnTool], spawnRefusal: 'stale' } as unknown as ToolContext;
    await checkSpawnBudget(ctx, [use('u0', 'plan__review')], b);
    expect(ctx.spawnRefusal).toBeUndefined();
    expect(b.check).not.toHaveBeenCalled();
  });
});
