/** The cap on the tools of one model call, checked before a step asks the model gateway. */
import { MODEL_CALL_TOOLS_MAX } from '@magnet/api-contract';
import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';

/**
 * Refuse a step with more tools than one model call accepts: the gateway would refuse every call
 * of it, so it fails for good, with words that say what to change.
 * @param input - the input the step runs with, so after the side-question filter.
 * @throws ApplicationFailure (non-retryable, type tooManyTools) when over the limit.
 */
export function assertToolLimit({ tools }: RunAgentStepInput): void {
  if (tools.length <= MODEL_CALL_TOOLS_MAX) return;
  const message =
    `This agent has ${String(tools.length)} tools for one model call; the limit is ` +
    `${String(MODEL_CALL_TOOLS_MAX)}. Remove a setup or turn off tools it does not need.`;
  throw ApplicationFailure.nonRetryable(message, WORKER_FAILURE_TYPES.tooManyTools);
}
