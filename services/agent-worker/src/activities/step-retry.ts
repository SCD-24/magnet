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

const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR_MIN = 500;

export function activityAttempt(): number | undefined {
  return inActivity() ? Context.current().info.attempt : undefined;
}

export function stepAttempt(deps: Pick<ActivityDeps, 'attempt'>): number | undefined {
  return (deps.attempt ?? activityAttempt)();
}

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

export function isTransientProviderFailure(err: unknown): boolean {
  return transientDetail(err) !== undefined;
}

function reasonFor(code: unknown, status: number | undefined): RetryReason {
  if (status === HTTP_TOO_MANY_REQUESTS || code === 'ResourceExhausted') return 'rate_limited';
  if (status !== undefined && status >= HTTP_SERVER_ERROR_MIN) return 'server_error';
  if (code === 'Unavailable' && status === undefined) return 'unavailable';
  return 'other';
}

export function retryReasonOf(
  err: unknown,
): { reason: RetryReason; upstreamStatus?: number } | undefined {
  const detail = transientDetail(err);
  if (detail === undefined) return undefined;
  const status = parseUpstreamStatus(detail[UPSTREAM_STATUS_DETAIL]);
  const reason = reasonFor(detail[MODEL_GATEWAY_CODE_DETAIL], status);
  return status === undefined ? { reason } : { reason, upstreamStatus: status };
}

export function retryDelayMs(failedAttempt: number): number {
  const { initialInterval, backoffCoefficient, maximumInterval } = STEP_RETRY_POLICY;
  return Math.min(initialInterval * backoffCoefficient ** (failedAttempt - 1), maximumInterval);
}

function retryable(err: unknown): boolean {
  if (err instanceof CancelledFailure || err instanceof StepAbandoned) return false;
  return !(err instanceof ApplicationFailure && err.nonRetryable);
}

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

export function retryNoteOf(err: unknown, attempt: number | undefined): RetryNote | undefined {
  if (attempt === undefined || !retryable(err)) return undefined;
  return { attempt, ...retryReasonOf(err) };
}

type RetryingStatus = Extract<AliveStatus, { kind: 'retrying' }>;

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

export function retryNotice(note: RetryNote): AliveStatus | undefined {
  if (note.reason === undefined) return undefined;
  return { ...retrying(note.attempt + 1, note), delayMs: retryDelayMs(note.attempt) };
}

export function retryingStatus(
  attempt: number | undefined,
  checkpoint: StepCheckpoint | undefined,
): AliveStatus | undefined {
  if (attempt === undefined || attempt <= 1 || checkpoint === undefined) return undefined;
  const note = checkpoint.lastRetry();
  if (note?.attempt !== attempt - 1) return retrying(attempt, { reason: 'stalled' });
  return note.reason === undefined ? undefined : retrying(attempt, note);
}

function endsStep(ctx: ToolContext, err: unknown): boolean {
  if (ctx.executed === true || err instanceof CancelledFailure) return true;
  return err instanceof ApplicationFailure && err.nonRetryable === true;
}

export type Failing = {
  ctx: ToolContext;
  input: RunAgentStepInput;
  state: RoundState;
  checkpoint: StepProgress | undefined;
  alive: AliveState;
};

function noteRetry(checkpoint: StepCheckpoint | undefined, note: RetryNote): void {
  try {
    checkpoint?.noteRetry(note);
  } catch {}
}

export async function failAttempt(
  deps: ActivityDeps,
  f: Failing,
  caught: unknown,
): Promise<unknown> {
  const attempt = stepAttempt(deps);
  const err = capStepRetry(caught, attempt);
  const terminal = !(err instanceof StepAbandoned) && endsStep(f.ctx, err);
  await recordFailedUsage(deps, f.input, terminal ? f.state.total : f.state.unsaved);
  if (terminal) await f.checkpoint?.discard();
  const note = terminal ? undefined : retryNoteOf(err, attempt);
  if (note === undefined) return err;
  noteRetry(f.checkpoint, note);
  f.alive.retry = retryNotice(note);
  if (f.alive.retry !== undefined) await sendTaskAlive(deps, f.input, f.alive.retry);
  return err;
}
