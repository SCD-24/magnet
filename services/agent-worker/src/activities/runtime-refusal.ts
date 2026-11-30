import { CONTROL_HELD_REASON } from '@magnet/runtime-contracts';
import { Code, ConnectError } from '@connectrpc/connect';
import { ApplicationFailure } from '@temporalio/activity';

/** gRPC codes by which the runtime refuses an action (nothing ran); the model sees an error. */
export const REFUSAL_CODES = new Set([
  Code.FailedPrecondition,
  Code.InvalidArgument,
  Code.PermissionDenied,
  Code.NotFound,
]);

/** Refusal reasons for a computer whose VM image is out of date, and a deployment without computers. */
export const VM_IMAGE_OUTDATED_REASON = 'vm_image_outdated';
export const COMPUTER_UNAVAILABLE_REASON = 'computer_unavailable';

const TOKEN_HINT =
  'the approval for this action could not be verified; nothing ran; propose the action again';

/** What the model is told for each reason the runtime refuses an action (nothing ran). */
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

/** Prefix of the runtime's refusal of a `wake_when` over a wake cap. */
export const WAKE_LIMIT_REASON = 'wake_limit_reached';

/** What the model is told when a pending-wake cap (per agent or per user) refused a `wake_when`. */
export const WAKE_LIMIT_PENDING_HINT =
  "list_wakes / cancel_wake your own wakes (or, with agent_id, those of an agent you may delegate tasks to), or ask the user to cancel other agents' wakes in the Pending wakes panel";

/** What the model is told when the daily registration cap refused a `wake_when`. */
export const WAKE_LIMIT_DAILY_HINT =
  'cancelling does not help; do not register more wakes now, and tell the user what you are waiting for';

/** The hint for a wake-limit refusal: the daily cap is the one whose message names no pending wakes. */
function wakeLimitHint(message: string): string {
  return message.includes('pending wakes') ? WAKE_LIMIT_PENDING_HINT : WAKE_LIMIT_DAILY_HINT;
}

/**
 * The tool error the model sees for a runtime refusal.
 * @param err - the refusal.
 * @param files - true for a files action, false for a computer action.
 * @returns the error text.
 */
export function refusalText(err: ConnectError, files: boolean): string {
  const reason = err.rawMessage;
  const hint = isWakeLimit(err) ? wakeLimitHint(reason) : REFUSAL_HINTS[reason];
  const subject = files ? 'files' : 'computer';
  return `${subject} action refused: ${err.rawMessage}${hint === undefined ? '' : ` (${hint})`}`;
}

/** Message of the Guard's `InvalidArgument` status when the connector rejected an ALLOWed call. */
export const INVALID_TOOL_ARGUMENTS = 'invalid_tool_arguments';

/**
 * Whether the Guard answered that the connector rejected the tool's arguments (the action was
 * allowed but did not run). Other `InvalidArgument` statuses (e.g. `request_id_conflict`) are not.
 * @param err - a caught error.
 * @returns true for the invalid-tool-arguments status.
 */
export function isInvalidToolArguments(err: unknown): boolean {
  return (
    err instanceof ConnectError &&
    err.code === Code.InvalidArgument &&
    err.rawMessage === INVALID_TOOL_ARGUMENTS
  );
}

/** What the model is told when the connector rejected the arguments of an ALLOWed call. */
export const REJECTED_ARGUMENTS_TEXT = 'invalid_arguments: the tool rejected the arguments';

/** Application failure type of a Guard `request_id_conflict`, which no retry can resolve. */
export const REQUEST_ID_CONFLICT_FAILURE = 'RequestIdConflict';

/**
 * Whether the Guard answered that the request id was already used for a different action.
 * @param err - a caught error.
 * @returns true for the request-id-conflict status.
 */
export function isRequestIdConflict(err: unknown): err is ConnectError {
  return (
    err instanceof ConnectError &&
    err.code === Code.InvalidArgument &&
    err.rawMessage === 'request_id_conflict'
  );
}

/**
 * Catch handler for a Guard proposal: a connector rejection of the arguments becomes undefined
 * (a tool error for the model); a request id conflict is a non-retryable failure (the same id
 * would conflict again); any other failure is a dependency failure and keeps propagating, so
 * Temporal retries the activity.
 * @param err - the proposal's failure.
 * @returns undefined for an invalid-arguments rejection.
 */
export function rejectedArguments(err: unknown): undefined {
  if (isRequestIdConflict(err)) {
    throw ApplicationFailure.nonRetryable(err.rawMessage, REQUEST_ID_CONFLICT_FAILURE);
  }
  if (!isInvalidToolArguments(err)) throw err;
  return undefined;
}

/**
 * Whether the runtime refused because the user holds the input lock.
 * @param err - a caught error.
 * @returns true for the control-held refusal.
 */
export function isControlHeld(err: unknown): boolean {
  return (
    err instanceof ConnectError &&
    err.code === Code.FailedPrecondition &&
    err.rawMessage === CONTROL_HELD_REASON
  );
}

/**
 * Whether the runtime refused because the decision outlived its allowed age.
 * @param err - a caught error.
 * @returns true for decision_expired.
 */
export function isDecisionExpired(err: unknown): boolean {
  return (
    err instanceof ConnectError &&
    err.code === Code.FailedPrecondition &&
    err.rawMessage === 'decision_expired'
  );
}

/**
 * Whether the runtime refused to return a result over its size cap (the action ran; the output
 * was not truncated, so nothing reached the caller).
 * @param err - a caught error.
 * @returns true for result_too_large.
 */
export function isResultTooLarge(err: unknown): boolean {
  return (
    err instanceof ConnectError &&
    err.code === Code.ResourceExhausted &&
    err.rawMessage === 'result_too_large'
  );
}

/**
 * Whether the runtime refused a `wake_when` because a wake cap is full (the wake was not
 * registered; the agent can free a slot or wait, so the task goes on with an error for the model).
 * The message carries the detail after the reason, so it is matched by prefix.
 * @param err - a caught error.
 * @returns true for a `wake_limit_reached` refusal.
 */
export function isWakeLimit(err: unknown): err is ConnectError {
  return (
    err instanceof ConnectError &&
    err.code === Code.ResourceExhausted &&
    err.rawMessage.startsWith(WAKE_LIMIT_REASON)
  );
}
