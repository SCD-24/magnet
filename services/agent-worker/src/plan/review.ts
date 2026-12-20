import { originField } from '@magnet/runtime-contracts';
import type { ModelBlock, SpawnCall } from '@magnet/runtime-contracts';
import type { ToolContext } from '../activities/tools.js';
import type { PlanCall, PlanOutcome, PlanStep } from './executor.js';

export const REVIEW_ACTION = 'review';
export const REVIEW_ID_MISSING_TEXT =
  'plan_failed: the review was requested but no reviewer could be started; ask for the review again';

export type ReviewStep = PlanStep & Pick<ToolContext, 'spawnRefusal' | 'origin'>;

export type ReviewOutcome =
  { spawn: SpawnCall } | { result: Extract<ModelBlock, { type: 'tool_result' }> };

function refused(toolUseId: string, content: string): ReviewOutcome {
  return { result: { type: 'tool_result', toolUseId, content, isError: true } };
}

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
