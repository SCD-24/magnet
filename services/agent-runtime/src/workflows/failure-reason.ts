import { ActivityFailure, ApplicationFailure, TimeoutFailure } from '@temporalio/workflow';
import {
  APPROVAL_EXPIRED_ERROR,
  MODEL_GATEWAY_CODE_DETAIL,
  parseUpstreamStatus,
  POLICY_REASONS_DETAIL,
  policyReasonsOf,
  UPSTREAM_STATUS_DETAIL,
  WORKER_FAILURE_TYPES,
} from '@magnet/runtime-contracts';
import type { TaskFailureCode } from '@magnet/runtime-contracts';

/**
 * How long a worker activity (one agent step) may wait for an agent-worker to pick it up.
 * Past this the step fails, the task is marked failed and the chat shows the reason, so the UI
 * clears its working state within a minute (#234) instead of waiting for a worker forever.
 */
export const WORKER_SCHEDULE_TO_START_SECONDS = 45;

/** Reason recorded when no agent-worker picked up a step in time. */
export const NO_WORKER_ERROR = `No agent worker picked up this message within ${String(
  WORKER_SCHEDULE_TO_START_SECONDS,
)} seconds. The agent-worker service may be down or not connected to Temporal.`;

/** What a task records in task.failed: a reason code for clients and a message for people. */
export interface TaskFailure {
  code: TaskFailureCode;
  message: string;
  /** HTTP status (100-599) of the model provider's answer, when the gateway reported one. */
  upstreamStatus?: number;
  /** Guard reason codes of the ASKs behind an approval_expired failure (#860 G2). */
  policyReasons?: string[];
}

/**
 * The Guard reason codes the workflow put on its own approval_expired failure; only reason codes
 * are kept (policyReasonsOf), so no free text reaches task.failed.
 */
function expiredReasons(error: unknown): string[] {
  if (!(error instanceof ApplicationFailure) || error.message !== APPROVAL_EXPIRED_ERROR) return [];
  for (const detail of error.details ?? []) {
    if (typeof detail !== 'object' || detail === null) continue;
    const raw = (detail as Record<string, unknown>)[POLICY_REASONS_DETAIL];
    if (Array.isArray(raw)) return policyReasonsOf(raw);
  }
  return [];
}

/** Model gateway Connect codes that mean the provider (or gateway) did not serve the call. */
const PROVIDER_GATEWAY_CODES: ReadonlySet<string> = new Set([
  'Unavailable',
  'ResourceExhausted',
  'DeadlineExceeded',
]);
/** Model gateway Connect codes that mean the credential was rejected. */
const AUTH_GATEWAY_CODES: ReadonlySet<string> = new Set(['Unauthenticated']);
/**
 * The model gateway's InvalidArgument message for a call over its tool cap, behind the code
 * prefix ConnectError puts on every message.
 */
const TOOL_CAP_REFUSAL = /^\[invalid_argument\] at most .* tools allowed/;

/** Whether `error` is an activity that timed out waiting in its task queue. */
function isScheduleToStartTimeout(error: unknown): boolean {
  if (!(error instanceof ActivityFailure)) return false;
  const { cause } = error;
  return cause instanceof TimeoutFailure && cause.timeoutType === 'SCHEDULE_TO_START';
}

/** The ApplicationFailure behind `error`: itself, or the cause of a failed activity. */
function applicationFailure(error: unknown): ApplicationFailure | undefined {
  if (error instanceof ApplicationFailure) return error;
  if (error instanceof ActivityFailure && error.cause instanceof ApplicationFailure) {
    return error.cause;
  }
  return undefined;
}

/** The model gateway Connect code name agent-worker put in the failure details, if any. */
function gatewayCode(failure: ApplicationFailure): string | undefined {
  for (const detail of failure.details ?? []) {
    if (typeof detail !== 'object' || detail === null) continue;
    const code = (detail as Record<string, unknown>)[MODEL_GATEWAY_CODE_DETAIL];
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/**
 * The provider's HTTP status agent-worker put in the failure details, if any. Only a gateway
 * failure carries one, and only a valid number (100-599) is taken: never text.
 */
function upstreamStatus(error: unknown): number | undefined {
  const failure = applicationFailure(error);
  if (failure === undefined || gatewayCode(failure) === undefined) return undefined;
  for (const detail of failure.details ?? []) {
    if (typeof detail !== 'object' || detail === null) continue;
    const raw = (detail as Record<string, unknown>)[UPSTREAM_STATUS_DETAIL];
    // agent-worker writes a number; a string here is not ours, so it is not read.
    const status = typeof raw === 'number' ? parseUpstreamStatus(raw) : undefined;
    if (status !== undefined) return status;
  }
  return undefined;
}

/** Budget periods agent-worker names in an AgentBudgetExceeded failure's details. */
const BUDGET_PERIODS: ReadonlySet<string> = new Set(['daily', 'monthly']);

/** Budget limits are stored as micro-dollars (USD x 1e6). */
const MICROS_PER_USD = 1_000_000;
const DOLLAR_DECIMALS = 2;
/** Under one dollar, show more digits so small limits stay distinguishable. */
const SUB_DOLLAR_DECIMALS = 4;

/**
 * Classify from structured fields (failure type, timeout type, gateway code), with one exception:
 * a gateway `InvalidArgument` whose message matches TOOL_CAP_REFUSAL is `too_many_tools`.
 */
function failureCode(error: unknown): TaskFailureCode {
  if (isScheduleToStartTimeout(error)) return 'no_worker';
  const failure = applicationFailure(error);
  if (failure === undefined) return 'unknown';
  if (failure.type === WORKER_FAILURE_TYPES.modelProviderNotConnected) return 'auth';
  if (failure.type === WORKER_FAILURE_TYPES.modelOutputLimit) return 'output_limit';
  if (failure.type === WORKER_FAILURE_TYPES.modelContextTooLong) return 'context_too_long';
  if (failure.type === WORKER_FAILURE_TYPES.agentBudgetExceeded) return 'budget';
  if (failure.type === WORKER_FAILURE_TYPES.tooManyTools) return 'too_many_tools';
  const code = gatewayCode(failure);
  if (code === undefined) return 'unknown';
  if (code === 'InvalidArgument' && TOOL_CAP_REFUSAL.test(failure.message)) return 'too_many_tools';
  if (AUTH_GATEWAY_CODES.has(code)) return 'auth';
  return PROVIDER_GATEWAY_CODES.has(code) ? 'provider' : 'unknown';
}

/**
 * The message for a budget stop: the period and limit agent-worker put in the failure details.
 * Nothing else from the details is read.
 * @param failure - the AgentBudgetExceeded failure.
 * @returns the message, or undefined when the details name no valid period and limit.
 */
function budgetMessage(failure: ApplicationFailure): string | undefined {
  for (const detail of failure.details ?? []) {
    if (typeof detail !== 'object' || detail === null) continue;
    const { period, limit } = detail as Record<string, unknown>;
    if (typeof period !== 'string' || !BUDGET_PERIODS.has(period)) continue;
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) continue;
    // Limits are micro-dollars (USD x 1e6); show dollars, with more digits under one dollar.
    const dollars = limit / MICROS_PER_USD;
    const amount = `$${dollars.toFixed(dollars < 1 ? SUB_DOLLAR_DECIMALS : DOLLAR_DECIMALS)}`;
    return `The agent's ${period} spend limit of ${amount} is reached, so this step was stopped.`;
  }
  return undefined;
}

/**
 * The message of the error behind a failed activity, so the record names the real cause
 * rather than Temporal's "Activity task failed" wrapper.
 * @param error - what the workflow caught.
 * @returns the cause's message, or undefined when there is no non-empty one.
 */
function causeMessage(error: unknown): string | undefined {
  if (!(error instanceof ActivityFailure)) return undefined;
  const { cause } = error;
  return cause instanceof Error && cause.message !== '' ? cause.message : undefined;
}

/** Longest failure message a task records; longer ones are cut so task.failed stays small. */
export const MAX_FAILURE_MESSAGE_LENGTH = 1000;

/**
 * Limit a failure message to MAX_FAILURE_MESSAGE_LENGTH characters.
 * @param message - the full message.
 * @returns the message unchanged when within the cap, else cut so the result, including a
 * trailing '…', is exactly the cap long.
 */
export function capMessage(message: string): string {
  if (message.length <= MAX_FAILURE_MESSAGE_LENGTH) return message;
  return `${message.slice(0, MAX_FAILURE_MESSAGE_LENGTH - 1)}…`;
}

/**
 * The failure a task records (task.failed `code` and `error`) for what ended its workflow.
 * A step nobody picked up gets a plain-words message; anything else keeps its own message.
 * @param error - what the workflow caught.
 * @returns the reason code, the message shown to the user and, for a provider failure that had
 * an HTTP status, that number as `upstreamStatus`.
 */
export function failureReason(error: unknown): TaskFailure {
  const code = failureCode(error);
  if (code === 'no_worker') return { code, message: NO_WORKER_ERROR };
  const fallback = error instanceof Error ? error.message : String(error);
  const failure = applicationFailure(error);
  const budget = code === 'budget' && failure !== undefined ? budgetMessage(failure) : undefined;
  const message = capMessage(budget ?? causeMessage(error) ?? fallback);
  const status = upstreamStatus(error);
  const reasons = expiredReasons(error);
  const policy = reasons.length > 0 ? { policyReasons: reasons } : {};
  return status === undefined
    ? { code, message, ...policy }
    : { code, message, upstreamStatus: status, ...policy };
}
