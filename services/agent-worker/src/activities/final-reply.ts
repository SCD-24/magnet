import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import type { GenerateResult } from './step.js';

/** Appended to a reply the model cut off at its output limit. */
export const CUT_OFF_NOTICE = '(Reply cut off: the model reached its output limit.)';

/**
 * The text to save as the final reply. An empty reply that hit the output limit fails
 * non-retryably; a partial one is kept with a notice that it was cut off.
 * @param res - the model response that ended the step.
 * @returns the reply text.
 */
export function finalText(res: GenerateResult): string {
  if (res.stopReason !== 'max_tokens') return res.text;
  if (res.text.trim() === '') {
    throw ApplicationFailure.nonRetryable(
      'model reached its output limit before replying',
      WORKER_FAILURE_TYPES.modelOutputLimit,
    );
  }
  return `${res.text}\n\n${CUT_OFF_NOTICE}`;
}
