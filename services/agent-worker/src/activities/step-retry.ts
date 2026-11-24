import {
  MODEL_GATEWAY_CODE_DETAIL,
  parseUpstreamStatus,
  STEP_MAX_ATTEMPTS,
  STEP_OTHER_FAILURE_MAX_ATTEMPTS,
  STEP_RETRY_POLICY,
  TRANSIENT_MODEL_GATEWAY_CODES,
  UPSTREAM_STATUS_DETAIL,
  WORKER_FAILURE_TYPES,
} from '@magnet/runtime-contracts';
import type { AliveStatus, RetryReason, RunAgentStepInput } from '@magnet/runtime-contracts';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import { StepAbandoned } from './cancellation.js';
import { inActivity } from './checkpoint.js';
import type { RetryNote, StepCheckpoint } from './checkpoint.js';
import { recordFailedUsage, sendTaskAlive, type AliveState } from './step-events.js';
import type { ActivityDeps } from './step.js';
import type { RoundState, StepProgress } from './step-checkpoint.js';
import type { ToolContext } from './tools.js';

/** HTTP status of a provider rate limit. */
const HTTP_TOO_MANY_REQUESTS = 429;
/** Lowest HTTP status of a provider server error. */
const HTTP_SERVER_ERROR_MIN = 500;

/**
 * The running step attempt, counted from 1 (Temporal's activity info); undefined outside an
 * activity.
 * @returns the attempt number, or undefined.
 */
export function activityAttempt(): number | undefined {
  return inActivity() ? Context.current().info.attempt : undefined;
}

/**
 * The running step attempt: the injected one, else the activity's.
 * @param deps - may inject the attempt.
 * @returns the attempt number (from 1), or undefined outside an activity.
 */
export function stepAttempt(deps: Pick<ActivityDeps, 'attempt'>): number | undefined {
  return (deps.attempt ?? activityAttempt)();
}

/** The details entry of a model gateway failure that names a transient gateway code, if any. */
function transientDetail(err: unknown): Record<string, unknown> | undefined {
  if (!(err instanceof ApplicationFailure) || err.type !== WORKER_FAILURE_TYPES.modelGateway) {
    return undefined;
  }
  return (err.details ?? []).find((detail): detail is Record<string, unknown> => {
    if (typeof detail !== 'object' || detail === null) return false;
    const code = (detail as Record<string, unknown>)[MODEL_GATEWAY_CODE_DETAIL];
    return typeof code === 'string' && TRANSIENT_MODEL_GATEWAY_CODES.has(code);
  });
}

/** Whether `err` is a model gateway failure a later attempt can get past (#844). */
export function isTransientProviderFailure(err: unknown): boolean {
  return transientDetail(err) !== undefined;
}

/** The retry reason of a transient gateway code and the provider's HTTP status (if known). */
function reasonFor(code: unknown, status: number | undefined): RetryReason {
  if (status === HTTP_TOO_MANY_REQUESTS || code === 'ResourceExhausted') return 'rate_limited';
  if (status !== undefined && status >= HTTP_SERVER_ERROR_MIN) return 'server_error';
  if (code === 'Unavailable' && status === undefined) return 'unavailable';
  return 'other';
}

/**
 * Why a transient provider failure is retried, from its structured details only (the gateway code
 * and the provider's HTTP status, never the message): 429 or ResourceExhausted is `rate_limited`,
 * a 5xx `server_error`, Unavailable with no status `unavailable`, anything else (DeadlineExceeded)
 * `other`. `upstreamStatus` is set when the status is known.
 * @param err - what the attempt threw.
 * @returns the reason, or undefined when `err` is not a transient provider failure.
 */
export function retryReasonOf(
  err: unknown,
): { reason: RetryReason; upstreamStatus?: number } | undefined {
  const detail = transientDetail(err);
  if (detail === undefined) return undefined;
  const status = parseUpstreamStatus(detail[UPSTREAM_STATUS_DETAIL]);
  const reason = reasonFor(detail[MODEL_GATEWAY_CODE_DETAIL], status);
  return status === undefined ? { reason } : { reason, upstreamStatus: status };
}

/**
 * The wait Temporal puts between a failed attempt and the next one under STEP_RETRY_POLICY.
 * @param failedAttempt - the attempt that failed (from 1).
 * @returns the wait in milliseconds.
 */
export function retryDelayMs(failedAttempt: number): number {
  const { initialInterval, backoffCoefficient, maximumInterval } = STEP_RETRY_POLICY;
  return Math.min(initialInterval * backoffCoefficient ** (failedAttempt - 1), maximumInterval);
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

/**
 * How an attempt that ends with `err` (already capped) is noted for the next attempt: undefined
 * when nothing retries it (outside an activity, a final failure, a cancellation or an abandoned
 * attempt), else its number with the reason of a transient provider failure.
 * @param err - the error the attempt ends with, after capStepRetry.
 * @param attempt - the attempt number (from 1), or undefined outside an activity.
 * @returns the note, or undefined.
 */
export function retryNoteOf(err: unknown, attempt: number | undefined): RetryNote | undefined {
  if (attempt === undefined || !retryable(err)) return undefined;
  return { attempt, ...retryReasonOf(err) };
}

/** The `retrying` variant of the live step status. */
type RetryingStatus = Extract<AliveStatus, { kind: 'retrying' }>;

/** The `retrying` status of attempt `attempt` out of STEP_MAX_ATTEMPTS. */
function retrying(attempt: number, note: Omit<RetryNote, 'attempt'>): RetryingStatus {
  const { reason, upstreamStatus } = note;
  return {
    kind: 'retrying',
    attempt,
    maxAttempts: STEP_MAX_ATTEMPTS,
    ...(reason === undefined ? {} : { reason }),
    ...(upstreamStatus === undefined ? {} : { upstreamStatus }),
  };
}

/**
 * The retry notice a failed attempt's last ping carries: the next attempt, the wait before it
 * (`delayMs`) and the reason. Undefined for a failure that is not a provider one.
 * @param note - how the attempt ended (see retryNoteOf).
 * @returns the status, or undefined.
 */
export function retryNotice(note: RetryNote): AliveStatus | undefined {
  if (note.reason === undefined) return undefined;
  return { ...retrying(note.attempt + 1, note), delayMs: retryDelayMs(note.attempt) };
}

/**
 * The status a retried attempt pings while it waits for its first model reply: attempt N of
 * STEP_MAX_ATTEMPTS with the reason of attempt N-1. An attempt N-1 that noted nothing stopped
 * without reporting (timed out or its worker was lost): `stalled`. Undefined on attempt 1, with
 * no checkpoint, or after a failure that is not a provider one.
 * @param attempt - the running attempt (from 1), or undefined outside an activity.
 * @param checkpoint - where the earlier attempt noted how it ended.
 * @returns the status, or undefined.
 */
export function retryingStatus(
  attempt: number | undefined,
  checkpoint: StepCheckpoint | undefined,
): AliveStatus | undefined {
  if (attempt === undefined || attempt <= 1 || checkpoint === undefined) return undefined;
  const note = checkpoint.lastRetry();
  if (note?.attempt !== attempt - 1) return retrying(attempt, { reason: 'stalled' });
  return note.reason === undefined ? undefined : retrying(attempt, note);
}

/** Whether a failed attempt ends the step: an action ran, it is not retryable, or it was cancelled. */
function endsStep(ctx: ToolContext, err: unknown): boolean {
  if (ctx.executed === true || err instanceof CancelledFailure) return true;
  return err instanceof ApplicationFailure && err.nonRetryable === true;
}

/** What a failed attempt needs to end: its context, state, checkpoint and alive state. */
export type Failing = {
  ctx: ToolContext;
  input: RunAgentStepInput;
  state: RoundState;
  checkpoint: StepProgress | undefined;
  alive: AliveState;
};

/** Note how a retried attempt ended; a failed heartbeat must not mask the attempt's own error. */
function noteRetry(checkpoint: StepCheckpoint | undefined, note: RetryNote): void {
  try {
    checkpoint?.noteRetry(note);
  } catch {
    // The activity is already over; the next attempt then reads the end as a stall.
  }
}

/**
 * End a failed step attempt and return the error to throw. An attempt Temporal retries notes how
 * it ended in the checkpoint and, for a transient provider failure, sends a last ping with the
 * retry notice (the attempt after it, the wait before it and the reason). A final failure sends
 * nothing extra.
 * @param deps - the step's dependencies.
 * @param f - the failed attempt.
 * @param caught - what the attempt threw.
 * @returns the error to throw.
 */
export async function failAttempt(
  deps: ActivityDeps,
  f: Failing,
  caught: unknown,
): Promise<unknown> {
  const attempt = stepAttempt(deps);
  // Past its retry cap (#844) a failure is made non-retryable here, so it ends the step below.
  const err = capStepRetry(caught, attempt);
  // An abandoned attempt is retried from the checkpoint: it records its unsaved spend, nothing else.
  const terminal = !(err instanceof StepAbandoned) && endsStep(f.ctx, err);
  // A retry carries the checkpointed usage on; only the calls it does not cover are recorded.
  await recordFailedUsage(deps, f.input, terminal ? f.state.total : f.state.unsaved);
  if (terminal) await f.checkpoint?.discard();
  const note = terminal ? undefined : retryNoteOf(err, attempt);
  if (note === undefined) return err;
  noteRetry(f.checkpoint, note);
  f.alive.retry = retryNotice(note);
  if (f.alive.retry !== undefined) await sendTaskAlive(deps, f.input, f.alive.retry);
  return err;
}
