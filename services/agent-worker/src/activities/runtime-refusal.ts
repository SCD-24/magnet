import { CONTROL_HELD_REASON } from '@magnet/runtime-contracts';
import { Code, ConnectError } from '@connectrpc/connect';
import { ApplicationFailure } from '@temporalio/activity';

export const REFUSAL_CODES = new Set([
  Code.FailedPrecondition,
  Code.InvalidArgument,
  Code.PermissionDenied,
  Code.NotFound,
]);

export const VM_IMAGE_OUTDATED_REASON = 'vm_image_outdated';
export const COMPUTER_UNAVAILABLE_REASON = 'computer_unavailable';

const TOKEN_HINT =
  'the approval for this action could not be verified; nothing ran; propose the action again';

const REFUSAL_HINTS: Record<string, string> = {
  decision_not_found: 'the approval for this action was not found; propose the action again',
  decision_expired: 'the approval for this action expired; propose the action again',
  token_missing: TOKEN_HINT,
  token_invalid: TOKEN_HINT,
  token_mismatch: TOKEN_HINT,
  decision_used: 'this action is already being carried out',
  [CONTROL_HELD_REASON]: 'the user is controlling the desktop',
  [VM_IMAGE_OUTDATED_REASON]: 'restart your computer to update it, then try again',
  [COMPUTER_UNAVAILABLE_REASON]: 'this deployment has no computers, so ~/ paths do not work',
};

export const WAKE_LIMIT_REASON = 'wake_limit_reached';

export const WAKE_LIMIT_PENDING_HINT =
  "list_wakes / cancel_wake your own wakes (or, with agent_id, those of an agent you may delegate tasks to), or ask the user to cancel other agents' wakes in the Pending wakes panel";

export function refusalText(err: ConnectError, files: boolean): string {
  const reason = err.rawMessage;
  const hint = isWakeLimit(err) ? WAKE_LIMIT_PENDING_HINT : REFUSAL_HINTS[reason];
  const subject = files ? 'files' : 'computer';
  return `${subject} action refused: ${err.rawMessage}${hint === undefined ? '' : ` (${hint})`}`;
}

export const INVALID_TOOL_ARGUMENTS = 'invalid_tool_arguments';

export function isInvalidToolArguments(err: unknown): boolean {
  return (
    err instanceof ConnectError &&
    err.code === Code.InvalidArgument &&
    err.rawMessage === INVALID_TOOL_ARGUMENTS
  );
}

export const REJECTED_ARGUMENTS_TEXT = 'invalid_arguments: the tool rejected the arguments';

export const REQUEST_ID_CONFLICT_FAILURE = 'RequestIdConflict';

export function isRequestIdConflict(err: unknown): err is ConnectError {
  return (
    err instanceof ConnectError &&
    err.code === Code.InvalidArgument &&
    err.rawMessage === 'request_id_conflict'
  );
}

export function rejectedArguments(err: unknown): undefined {
  if (isRequestIdConflict(err)) {
    throw ApplicationFailure.nonRetryable(err.rawMessage, REQUEST_ID_CONFLICT_FAILURE);
  }
  if (!isInvalidToolArguments(err)) throw err;
  return undefined;
}

export function isControlHeld(err: unknown): boolean {
  return (
    err instanceof ConnectError &&
    err.code === Code.FailedPrecondition &&
    err.rawMessage === CONTROL_HELD_REASON
  );
}

export function isDecisionExpired(err: unknown): boolean {
  return (
    err instanceof ConnectError &&
    err.code === Code.FailedPrecondition &&
    err.rawMessage === 'decision_expired'
  );
}

export function isResultTooLarge(err: unknown): boolean {
  return (
    err instanceof ConnectError &&
    err.code === Code.ResourceExhausted &&
    err.rawMessage === 'result_too_large'
  );
}

export function isWakeLimit(err: unknown): err is ConnectError {
  return (
    err instanceof ConnectError &&
    err.code === Code.ResourceExhausted &&
    err.rawMessage.startsWith(WAKE_LIMIT_REASON)
  );
}
