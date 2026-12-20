import { z } from 'zod';
import { UPSTREAM_STATUS_MAX, UPSTREAM_STATUS_MIN } from './task-events.js';

export const STEP_MAX_ATTEMPTS = 6;

export const STEP_OTHER_FAILURE_MAX_ATTEMPTS = 3;

export const STEP_RETRY_INITIAL_INTERVAL_MS = 5_000;

export const STEP_RETRY_BACKOFF_COEFFICIENT = 2;

export const STEP_RETRY_MAXIMUM_INTERVAL_MS = 60_000;

export const STEP_RETRY_POLICY = {
  maximumAttempts: STEP_MAX_ATTEMPTS,
  initialInterval: STEP_RETRY_INITIAL_INTERVAL_MS,
  backoffCoefficient: STEP_RETRY_BACKOFF_COEFFICIENT,
  maximumInterval: STEP_RETRY_MAXIMUM_INTERVAL_MS,
} as const;

export const TRANSIENT_MODEL_GATEWAY_CODES: ReadonlySet<string> = new Set([
  'Unavailable',
  'ResourceExhausted',
  'DeadlineExceeded',
]);

export const RETRY_REASONS = [
  'stalled',
  'unavailable',
  'rate_limited',
  'server_error',
  'other',
] as const;

export type RetryReason = (typeof RETRY_REASONS)[number];

const retryingAliveStatusSchema = z.object({
  kind: z.literal('retrying'),
  attempt: z.number().int().positive(),
  maxAttempts: z.number().int().positive(),
  nextRetryAt: z.iso.datetime().optional(),
  delayMs: z.number().int().nonnegative().optional(),
  reason: z.enum(RETRY_REASONS).optional(),
  upstreamStatus: z.number().int().min(UPSTREAM_STATUS_MIN).max(UPSTREAM_STATUS_MAX).optional(),
});

const slowAliveStatusSchema = z.object({
  kind: z.literal('slow'),
  waitingMs: z.number().int().nonnegative(),
});

export const aliveStatusSchema = z.discriminatedUnion('kind', [
  retryingAliveStatusSchema,
  slowAliveStatusSchema,
]);

export type AliveStatus = z.infer<typeof aliveStatusSchema>;
