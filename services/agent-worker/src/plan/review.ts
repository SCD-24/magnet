/**
 * The `review` action of the plan tool. The worker files the request through the plan function
 * and hands the runtime a spawn call that carries only the review id: the runtime builds the
 * reviewer's name, instructions and tools itself, and the reviewer's answer comes back as the tool
 * result of the call. Nothing the model wrote reaches the reviewer through the spawn call; the
 * `context` it gave is stored by the plan function.
 */
import { originField } from '@magnet/runtime-contracts';
import type { ModelBlock, SpawnCall } from '@magnet/runtime-contracts';
import type { ToolContext } from '../activities/tools.js';
import type { PlanCall, PlanOutcome, PlanStep } from './executor.js';

/** The plan action that asks for a review. */
export const REVIEW_ACTION = 'review';
/** Tool error when the store filed a request and answered no review id; no reviewer is started. */
export const REVIEW_ID_MISSING_TEXT =
  'plan_failed: the review was requested but no reviewer could be started; ask for the review again';

/** What a review request needs from the step: a plan step, its spawn budget and its origin. */
export type ReviewStep = PlanStep & Pick<ToolContext, 'spawnRefusal' | 'origin'>;

/** The spawn call the runtime finishes a review request with, or the tool result that ends it. */
export type ReviewOutcome =
  { spawn: SpawnCall } | { result: Extract<ModelBlock, { type: 'tool_result' }> };

/** An error tool result of the review use. */
function refused(toolUseId: string, content: string): ReviewOutcome {
  return { result: { type: 'tool_result', toolUseId, content, isError: true } };
}

/**
 * File a review request and shape it into the spawn call of its reviewer. A step whose spawn
 * budget refuses spawns is answered with that refusal and calls nothing. A failure of the plan
 * call is an error result with its text. On success the step is marked executed and the spawn
 * call carries the review id as its request id, an empty input, the step's taint and origin, and
 * the review mark.
 * @param step - the plan step with its spawn refusal and origin.
 * @param use - the tool use id and the validated input of the `review` use.
 * @param execute - runs one plan action through its plan function.
 * @returns the spawn call, or an error tool result.
 */
export async function requestReview(
  step: ReviewStep,
  use: { toolUseId: string; input: Record<string, unknown> },
  execute: (call: PlanCall) => Promise<PlanOutcome>,
): Promise<ReviewOutcome> {
  if (step.spawnRefusal !== undefined) return refused(use.toolUseId, step.spawnRefusal);
  const res = await execute({ step, action: REVIEW_ACTION, input: use.input });
  if (!res.ok) return refused(use.toolUseId, res.text);
  step.executed = true;
  const reviewId = res.result['review_id'];
  if (typeof reviewId !== 'string' || reviewId === '') {
    return refused(use.toolUseId, REVIEW_ID_MISSING_TEXT);
  }
  const taint = [...(step.taint ?? [])];
  const call = { toolUseId: use.toolUseId, requestId: reviewId, input: {}, taint };
  return { spawn: { ...call, ...originField(step.origin), review: { reviewId } } };
}
