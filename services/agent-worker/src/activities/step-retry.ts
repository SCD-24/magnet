import {
  MODEL_GATEWAY_CODE_DETAIL,
  STEP_MAX_ATTEMPTS,
  STEP_OTHER_FAILURE_MAX_ATTEMPTS,
  TRANSIENT_MODEL_GATEWAY_CODES,
  WORKER_FAILURE_TYPES,
} from '@magnet/runtime-contracts';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import { StepAbandoned } from './cancellation.js';
import { inActivity } from './checkpoint.js';

/**
 * The running step attempt, counted from 1 (Temporal's activity info); undefined outside an
 * activity.
 * @returns the attempt number, or undefined.
 */
export function activityAttempt(): number | undefined {
  return inActivity() ? Context.current().info.attempt : undefined;
}

/** Whether `err` is a model gateway failure a later attempt can get past (#844). */
export function isTransientProviderFailure(err: unknown): boolean {
  if (!(err instanceof ApplicationFailure) || err.type !== WORKER_FAILURE_TYPES.modelGateway) {
    return false;
  }
  return (err.details ?? []).some((detail) => {
    if (typeof detail !== 'object' || detail === null) return false;
    const code = (detail as Record<string, unknown>)[MODEL_GATEWAY_CODE_DETAIL];
    return typeof code === 'string' && TRANSIENT_MODEL_GATEWAY_CODES.has(code);
  });
}

/** Whether Temporal would retry `err` at all: not a cancellation and not already final. */
function retryable(err: unknown): boolean {
  if (err instanceof CancelledFailure || err instanceof StepAbandoned) return false;
  return !(err instanceof ApplicationFailure && err.nonRetryable);
}

/**
 * The failure a step attempt ends with. The task workflow allows a step STEP_MAX_ATTEMPTS
 * attempts so a transient provider failure (429, 5xx, 529, a dropped connection, a timeout) can
 * wait out a short overload. Any other retryable failure keeps the earlier cap: from attempt
 * STEP_OTHER_FAILURE_MAX_ATTEMPTS on it becomes non-retryable. A transient one becomes
 * non-retryable on attempt STEP_MAX_ATTEMPTS, so the last attempt knows it ends the step (it
 * records the carried usage and drops the checkpoint). Message, type and details are kept so the
 * workflow still classifies the failure. Cancellations, abandoned attempts and failures that are
 * already non-retryable pass through unchanged.
 * @param err - what the attempt threw.
 * @param attempt - the attempt number (from 1); undefined outside an activity (nothing is capped).
 * @returns the error to throw.
 */
export function capStepRetry(err: unknown, attempt: number | undefined): unknown {
  if (attempt === undefined || !retryable(err)) return err;
  const cap = isTransientProviderFailure(err) ? STEP_MAX_ATTEMPTS : STEP_OTHER_FAILURE_MAX_ATTEMPTS;
  if (attempt < cap) return err;
  const failure = err instanceof ApplicationFailure ? err : undefined;
  const error = err instanceof Error ? err : new Error(String(err));
  return ApplicationFailure.create({
    message: error.message,
    type: failure?.type ?? error.name,
    nonRetryable: true,
    ...(failure?.details ? { details: [...failure.details] } : {}),
    cause: error,
  });
}
