import { withUserContext } from '@magnet/db';
import { originField } from '@magnet/runtime-contracts';
import type { SpawnCall } from '@magnet/runtime-contracts';
import { planArgs } from './args.js';
import { callPlan, failureText, PLAN_ROLE_SQL } from './queries.js';
import type { RUN_FUNCTIONS } from './queries.js';
import type { ReviewStep } from './review.js';

export const RUN_ID_MISSING_TEXT =
  'plan_failed: the run was requested but no run could be started; ask for it again';

export type RunStep = ReviewStep;

export type RunFunction = (typeof RUN_FUNCTIONS)[keyof typeof RUN_FUNCTIONS];

export type RunOutcome =
  { spawn: SpawnCall } | { answer: Record<string, unknown> } | { error: string };

function spawnOf(step: RunStep, toolUseId: string, runId: string): SpawnCall {
  const call = { toolUseId, requestId: runId, input: {}, taint: [...(step.taint ?? [])] };
  return { ...call, ...originField(step.origin), planRun: { runId } };
}

function outcomeOf(step: RunStep, toolUseId: string, answer: Record<string, unknown>): RunOutcome {
  const { mode, run_id: runId } = answer;
  if (mode !== 'runtime' && !(mode === undefined && runId !== undefined)) return { answer };
  if (typeof runId !== 'string' || runId === '') return { error: RUN_ID_MISSING_TEXT };
  step.executed = true;
  return { spawn: spawnOf(step, toolUseId, runId) };
}

export async function requestRun(
  step: RunStep,
  use: { toolUseId: string; action: string; input: Record<string, unknown> },
  fn: RunFunction,
): Promise<RunOutcome> {
  const built = planArgs(use.action, use.input, step);
  if (!built.ok) return { error: built.text };
  const tainted = (step.taint ?? []).length > 0;
  try {
    const answer = await withUserContext(step.pool, step.userId, async (c) => {
      await c.query(PLAN_ROLE_SQL);
      return callPlan(c, fn, step.taskId, built.args, tainted);
    });
    return outcomeOf(step, use.toolUseId, answer);
  } catch (err) {
    return { error: failureText(step, use.action, err) };
  }
}
