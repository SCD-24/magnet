/**
 * The `verify` and `checks` actions of the plan tool when the runtime runs them. The worker asks
 * the plan store for a run through a request function; the store files the run and the worker
 * hands the runtime a spawn call that carries only the run id and the plan-run mark. The runtime
 * runs the checks and answers the call; the worker runs no check. A plan run is not a sub-agent,
 * so the spawn budget of the step is not consulted.
 */
import { withUserContext } from '@magnet/db';
import { originField } from '@magnet/runtime-contracts';
import type { SpawnCall } from '@magnet/runtime-contracts';
import { planArgs } from './args.js';
import { callPlan, failureText, PLAN_ROLE_SQL } from './queries.js';
import type { RUN_FUNCTIONS } from './queries.js';
import type { ReviewStep } from './review.js';

/** Tool error when the store answered a runtime run and no run id; no run is started. */
export const RUN_ID_MISSING_TEXT =
  'plan_failed: the run was requested but no run could be started; ask for it again';

/** What a run request needs from the step: a plan step with its taint and origin. */
export type RunStep = ReviewStep;

/** A request function that files a run. */
export type RunFunction = (typeof RUN_FUNCTIONS)[keyof typeof RUN_FUNCTIONS];

/**
 * How a run request ends: the spawn call the runtime finishes it with, the store's answer when it
 * filed no run (the caller decides what it means), or a tool error text.
 */
export type RunOutcome =
  { spawn: SpawnCall } | { answer: Record<string, unknown> } | { error: string };

/** The spawn call of a filed run: its id as the request id, an empty input and the plan-run mark. */
function spawnOf(step: RunStep, toolUseId: string, runId: string): SpawnCall {
  const call = { toolUseId, requestId: runId, input: {}, taint: [...(step.taint ?? [])] };
  return { ...call, ...originField(step.origin), planRun: { runId } };
}

/** The outcome of the store's answer: a runtime answer or a bare run id files a run. */
function outcomeOf(step: RunStep, toolUseId: string, answer: Record<string, unknown>): RunOutcome {
  const { mode, run_id: runId } = answer;
  if (mode !== 'runtime' && !(mode === undefined && runId !== undefined)) return { answer };
  if (typeof runId !== 'string' || runId === '') return { error: RUN_ID_MISSING_TEXT };
  step.executed = true;
  return { spawn: spawnOf(step, toolUseId, runId) };
}

/**
 * Ask the store for a run and shape its answer. A failure of the call is an error text; on a
 * filed run the step is marked executed and the spawn call carries the run id as its request id,
 * an empty input, the step's taint and origin, and the plan-run mark.
 * @param step - the plan step with its taint and origin.
 * @param use - the tool use id, the plan action and the validated input.
 * @param fn - the request function: RUN_FUNCTIONS of the action.
 * @returns the spawn call, the store's answer when it filed no run, or an error text.
 */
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
