import { MODEL_CALL_TOOLS_MAX } from '@magnet/api-contract';
import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';

export function assertToolLimit({ tools }: RunAgentStepInput): void {
  if (tools.length <= MODEL_CALL_TOOLS_MAX) return;
  const message =
    `This agent has ${String(tools.length)} tools for one model call; the limit is ` +
    `${String(MODEL_CALL_TOOLS_MAX)}. Remove a setup or turn off tools it does not need.`;
  throw ApplicationFailure.nonRetryable(message, WORKER_FAILURE_TYPES.tooManyTools);
}
