import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import type { GenerateResult } from './step.js';

export const CUT_OFF_NOTICE = '(Reply cut off: the model reached its output limit.)';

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
