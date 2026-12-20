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

export const WORKER_SCHEDULE_TO_START_SECONDS = 45;

export const NO_WORKER_ERROR = `No agent worker picked up this message within ${String(
  WORKER_SCHEDULE_TO_START_SECONDS,
)} seconds. The agent-worker service may be down or not connected to Temporal.`;

export interface TaskFailure {
  code: TaskFailureCode;
  message: string;
  upstreamStatus?: number;
  policyReasons?: string[];
}

function expiredReasons(error: unknown): string[] {
  if (!(error instanceof ApplicationFailure) || error.message !== APPROVAL_EXPIRED_ERROR) return [];
  for (const detail of error.details ?? []) {
    if (typeof detail !== 'object' || detail === null) continue;
    const raw = (detail as Record<string, unknown>)[POLICY_REASONS_DETAIL];
    if (Array.isArray(raw)) return policyReasonsOf(raw);
  }
  return [];
}

const PROVIDER_GATEWAY_CODES: ReadonlySet<string> = new Set([
  'Unavailable',
  'ResourceExhausted',
  'DeadlineExceeded',
]);
const AUTH_GATEWAY_CODES: ReadonlySet<string> = new Set(['Unauthenticated']);
const TOOL_CAP_REFUSAL = /^\[invalid_argument\] at most .* tools allowed/;

function isScheduleToStartTimeout(error: unknown): boolean {
  if (!(error instanceof ActivityFailure)) return false;
  const { cause } = error;
  return cause instanceof TimeoutFailure && cause.timeoutType === 'SCHEDULE_TO_START';
}

function applicationFailure(error: unknown): ApplicationFailure | undefined {
  if (error instanceof ApplicationFailure) return error;
  if (error instanceof ActivityFailure && error.cause instanceof ApplicationFailure) {
    return error.cause;
  }
  return undefined;
}

function gatewayCode(failure: ApplicationFailure): string | undefined {
  for (const detail of failure.details ?? []) {
    if (typeof detail !== 'object' || detail === null) continue;
    const code = (detail as Record<string, unknown>)[MODEL_GATEWAY_CODE_DETAIL];
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function upstreamStatus(error: unknown): number | undefined {
  const failure = applicationFailure(error);
  if (failure === undefined || gatewayCode(failure) === undefined) return undefined;
  for (const detail of failure.details ?? []) {
    if (typeof detail !== 'object' || detail === null) continue;
    const raw = (detail as Record<string, unknown>)[UPSTREAM_STATUS_DETAIL];
    const status = typeof raw === 'number' ? parseUpstreamStatus(raw) : undefined;
    if (status !== undefined) return status;
  }
  return undefined;
}

const BUDGET_PERIODS: ReadonlySet<string> = new Set(['daily', 'monthly']);

const MICROS_PER_USD = 1_000_000;
const DOLLAR_DECIMALS = 2;
const SUB_DOLLAR_DECIMALS = 4;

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

function budgetMessage(failure: ApplicationFailure): string | undefined {
  for (const detail of failure.details ?? []) {
    if (typeof detail !== 'object' || detail === null) continue;
    const { period, limit } = detail as Record<string, unknown>;
    if (typeof period !== 'string' || !BUDGET_PERIODS.has(period)) continue;
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) continue;
    const dollars = limit / MICROS_PER_USD;
    const amount = `$${dollars.toFixed(dollars < 1 ? SUB_DOLLAR_DECIMALS : DOLLAR_DECIMALS)}`;
    return `The agent's ${period} spend limit of ${amount} is reached, so this step was stopped.`;
  }
  return undefined;
}

function causeMessage(error: unknown): string | undefined {
  if (!(error instanceof ActivityFailure)) return undefined;
  const { cause } = error;
  return cause instanceof Error && cause.message !== '' ? cause.message : undefined;
}

export const MAX_FAILURE_MESSAGE_LENGTH = 1000;

export function capMessage(message: string): string {
  if (message.length <= MAX_FAILURE_MESSAGE_LENGTH) return message;
  return `${message.slice(0, MAX_FAILURE_MESSAGE_LENGTH - 1)}…`;
}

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
