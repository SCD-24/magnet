/**
 * Retry of one agent step (the agent-worker `runAgentStep` activity, #844). Temporal retries a
 * failed attempt from its last checkpoint with exponential backoff. A transient model provider
 * failure (see TRANSIENT_MODEL_GATEWAY_CODES) may use every attempt of STEP_MAX_ATTEMPTS, so a
 * provider overload of a few minutes does not fail the task. Any other retryable failure ends the
 * step after STEP_OTHER_FAILURE_MAX_ATTEMPTS: agent-worker makes it non-retryable on that attempt.
 */

/** Attempts of one step in all (the first one included) for a transient provider failure. */
export const STEP_MAX_ATTEMPTS = 6;

/** Attempts of one step in all for any other retryable failure (the cap before #844). */
export const STEP_OTHER_FAILURE_MAX_ATTEMPTS = 3;

/** Wait before the first retry of a step. */
export const STEP_RETRY_INITIAL_INTERVAL_MS = 5_000;

/** Factor the wait grows by with each retry. */
export const STEP_RETRY_BACKOFF_COEFFICIENT = 2;

/** Longest wait between two attempts of a step. */
export const STEP_RETRY_MAXIMUM_INTERVAL_MS = 60_000;

/**
 * Temporal retry policy of the step activity: waits 5, 10, 20, 40 and 60 s between attempts
 * (about 2.25 min in all). Only a transient provider failure reaches the last attempt.
 */
export const STEP_RETRY_POLICY = {
  maximumAttempts: STEP_MAX_ATTEMPTS,
  initialInterval: STEP_RETRY_INITIAL_INTERVAL_MS,
  backoffCoefficient: STEP_RETRY_BACKOFF_COEFFICIENT,
  maximumInterval: STEP_RETRY_MAXIMUM_INTERVAL_MS,
} as const;

/**
 * Model gateway Connect code names (the `modelGatewayCode` failure detail) that mean the provider
 * or the gateway did not serve the call this time: an outage, a 5xx or 529 overload, a dropped
 * connection (Unavailable), a 429 rate limit (ResourceExhausted) or a timeout (DeadlineExceeded).
 * A later attempt can succeed. A rejected credential or request (Unauthenticated, InvalidArgument:
 * 400, 401, 403, 413, 422) is never in this set.
 */
export const TRANSIENT_MODEL_GATEWAY_CODES: ReadonlySet<string> = new Set([
  'Unavailable',
  'ResourceExhausted',
  'DeadlineExceeded',
]);
