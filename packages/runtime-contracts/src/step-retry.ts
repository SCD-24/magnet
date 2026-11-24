import { z } from 'zod';
import { UPSTREAM_STATUS_MAX, UPSTREAM_STATUS_MIN } from './task-events.js';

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

/**
 * Why a step is being retried, from structured failure fields only (never provider text):
 * `stalled` (the earlier attempt stopped without reporting, e.g. timed out), `unavailable` (the
 * gateway answered Unavailable with no HTTP status), `rate_limited` (429 or ResourceExhausted),
 * `server_error` (a 5xx) or `other` (any other transient failure, such as DeadlineExceeded).
 */
export const RETRY_REASONS = [
  'stalled',
  'unavailable',
  'rate_limited',
  'server_error',
  'other',
] as const;

/** Why a step is being retried (see RETRY_REASONS). */
export type RetryReason = (typeof RETRY_REASONS)[number];

/**
 * Live status of a step that is retrying or waiting on the model provider. The agent-worker
 * `task_alive` ping carries it so chat can show the wait as it happens. `attempt` counts the
 * attempt about to run or running (1-based), out of `maxAttempts` (STEP_MAX_ATTEMPTS for a
 * transient provider failure). `nextRetryAt` (ISO 8601) or `delayMs` (wait left before the next
 * attempt) are optional; a status may carry neither. `reason` says why the earlier attempt
 * failed, and `upstreamStatus` the provider's HTTP status when it is known.
 */
const retryingAliveStatusSchema = z.object({
  kind: z.literal('retrying'),
  attempt: z.number().int().positive(),
  maxAttempts: z.number().int().positive(),
  nextRetryAt: z.iso.datetime().optional(),
  delayMs: z.number().int().nonnegative().optional(),
  reason: z.enum(RETRY_REASONS).optional(),
  upstreamStatus: z.number().int().min(UPSTREAM_STATUS_MIN).max(UPSTREAM_STATUS_MAX).optional(),
});

/**
 * Live status of a step that has waited on the model provider for `waitingMs` (milliseconds so
 * far) without a retry in progress. Chat shows it as "Waiting on the model provider, N min".
 */
const slowAliveStatusSchema = z.object({
  kind: z.literal('slow'),
  waitingMs: z.number().int().nonnegative(),
});

/**
 * Live step status carried by the agent-worker `task_alive` ping, discriminated on `kind`:
 * `retrying` while a failed attempt is retried, `slow` while the provider is still answering.
 */
export const aliveStatusSchema = z.discriminatedUnion('kind', [
  retryingAliveStatusSchema,
  slowAliveStatusSchema,
]);

/** Live step status parsed from the `task_alive` ping (see aliveStatusSchema). */
export type AliveStatus = z.infer<typeof aliveStatusSchema>;
