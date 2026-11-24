import { Code, ConnectError } from '@connectrpc/connect';
import { STEP_MAX_ATTEMPTS, STEP_OTHER_FAILURE_MAX_ATTEMPTS } from '@magnet/runtime-contracts';
import { ApplicationFailure, CancelledFailure } from '@temporalio/activity';
import { describe, expect, it, vi } from 'vitest';
import { StepAbandoned } from './cancellation.js';
import { gatewayFailure } from './gateway-failure.js';
import { allow, base, harness, liveness, textRes, useRes } from './step-harness.js';
import type { HarnessExtra } from './step-harness.js';
import { memoryCheckpoint, memoryResultStore } from './checkpoint.js';
import { SLOW_MODEL_CALL_MS } from './step-events.js';
import {
  activityAttempt,
  capStepRetry,
  isTransientProviderFailure,
  retryDelayMs,
  retryReasonOf,
} from './step-retry.js';

const gateway = (code: Code, status?: string) =>
  gatewayFailure(
    new ConnectError(
      'x',
      code,
      status === undefined ? undefined : { 'x-magnet-upstream-status': status },
    ),
  );

describe('isTransientProviderFailure', () => {
  it.each([
    ['Unavailable (5xx, 529, dropped connection)', Code.Unavailable, true],
    ['ResourceExhausted (429)', Code.ResourceExhausted, true],
    ['DeadlineExceeded', Code.DeadlineExceeded, true],
    ['Unauthenticated (401/403)', Code.Unauthenticated, false],
    ['InvalidArgument (400/413/422)', Code.InvalidArgument, false],
    ['Internal', Code.Internal, false],
    ['PermissionDenied (model not allowed)', Code.PermissionDenied, false],
  ])('%s -> %s', (_name, code, transient) => {
    expect(isTransientProviderFailure(gateway(code))).toBe(transient);
  });

  it('is false for a failure that is not a model gateway one', () => {
    expect(isTransientProviderFailure(new Error('boom'))).toBe(false);
    expect(
      isTransientProviderFailure(
        ApplicationFailure.create({
          type: 'Other',
          details: [{ modelGatewayCode: 'Unavailable' }],
        }),
      ),
    ).toBe(false);
    expect(
      isTransientProviderFailure(ApplicationFailure.create({ type: 'ModelGatewayError' })),
    ).toBe(false);
  });
});

describe('capStepRetry', () => {
  it('keeps the attempt cap at 6 for a transient provider failure and 3 for any other', () => {
    expect(STEP_MAX_ATTEMPTS).toBe(6);
    expect(STEP_OTHER_FAILURE_MAX_ATTEMPTS).toBe(3);
  });

  it('leaves every failure alone outside an activity', () => {
    const err = new Error('boom');
    expect(capStepRetry(err, undefined)).toBe(err);
  });

  it('keeps a transient provider failure retryable until the last attempt', () => {
    for (let attempt = 1; attempt < STEP_MAX_ATTEMPTS; attempt++) {
      const err = gateway(Code.Unavailable, '529');
      expect(capStepRetry(err, attempt)).toBe(err);
    }
  });

  it('makes a transient provider failure final on the last attempt, keeping its details', () => {
    const err = gateway(Code.ResourceExhausted, '429');
    const capped = capStepRetry(err, STEP_MAX_ATTEMPTS);
    expect(capped).toMatchObject({
      message: err.message,
      type: 'ModelGatewayError',
      nonRetryable: true,
      details: [{ modelGatewayCode: 'ResourceExhausted', upstreamStatus: 429 }],
      cause: err,
    });
  });

  it('keeps any other retryable failure retryable before attempt 3 only', () => {
    const err = new Error('db down');
    expect(capStepRetry(err, 1)).toBe(err);
    expect(capStepRetry(err, STEP_OTHER_FAILURE_MAX_ATTEMPTS - 1)).toBe(err);
    const capped = capStepRetry(err, STEP_OTHER_FAILURE_MAX_ATTEMPTS);
    expect(capped).toMatchObject({ message: 'db down', type: 'Error', nonRetryable: true });
  });

  it('caps a retryable ApplicationFailure of another type with its type and details', () => {
    const err = ApplicationFailure.create({ message: 'm', type: 'T', details: [{ a: 1 }] });
    expect(capStepRetry(err, STEP_OTHER_FAILURE_MAX_ATTEMPTS)).toMatchObject({
      type: 'T',
      nonRetryable: true,
      details: [{ a: 1 }],
    });
  });

  it('passes cancellations, abandoned attempts and final failures through', () => {
    const final = gateway(Code.InvalidArgument, '400');
    const cancelled = new CancelledFailure('stop');
    const abandoned = new StepAbandoned();
    for (const err of [final, cancelled, abandoned]) {
      expect(capStepRetry(err, STEP_MAX_ATTEMPTS)).toBe(err);
    }
  });

  it('has no attempt outside an activity', () => {
    expect(activityAttempt()).toBeUndefined();
  });
});

describe('runAgentStep retry cap', () => {
  const unavailable = () => new ConnectError('gateway down', Code.Unavailable);

  function setup(responses: Parameters<typeof harness>[0], attempt: { n: number }) {
    const details = { value: undefined as unknown };
    const store = memoryResultStore();
    return harness(responses, [allow('ok')], undefined, {
      resultStore: store,
      checkpoint: (key) => memoryCheckpoint(key, { details, store }),
      attempt: () => attempt.n,
    });
  }

  it('lets a transient provider failure be retried past attempt 3 and then succeed', async () => {
    const attempt = { n: 1 };
    const h = setup(
      [unavailable(), unavailable(), unavailable(), unavailable(), textRes('done')],
      attempt,
    );
    for (; attempt.n <= 4; attempt.n++) {
      await expect(h.acts.runAgentStep(base)).rejects.toMatchObject({ nonRetryable: false });
    }
    const res = await h.acts.runAgentStep(base);
    expect(res.kind).toBe('replied');
  });

  it('ends the step on the last attempt of a transient provider failure', async () => {
    const h = setup([unavailable()], { n: STEP_MAX_ATTEMPTS });
    await expect(h.acts.runAgentStep(base)).rejects.toMatchObject({
      type: 'ModelGatewayError',
      nonRetryable: true,
    });
  });

  it('keeps a request the provider refused final on the first attempt', async () => {
    const h = setup([new ConnectError('too long', Code.InvalidArgument)], { n: 1 });
    await expect(h.acts.runAgentStep(base)).rejects.toMatchObject({ nonRetryable: true });
  });

  it('ends a non-provider failure on attempt 3, as before', async () => {
    const h = setup([new Error('boom')], { n: STEP_OTHER_FAILURE_MAX_ATTEMPTS });
    await expect(h.acts.runAgentStep(base)).rejects.toMatchObject({
      message: 'boom',
      nonRetryable: true,
    });
  });
});

describe('retryReasonOf', () => {
  it.each([
    ['a stall-free Unavailable with no status', Code.Unavailable, undefined, 'unavailable'],
    ['a 503', Code.Unavailable, '503', 'server_error'],
    ['a 529 overload', Code.Unavailable, '529', 'server_error'],
    ['a 429', Code.ResourceExhausted, '429', 'rate_limited'],
    ['ResourceExhausted with no status', Code.ResourceExhausted, undefined, 'rate_limited'],
    ['DeadlineExceeded', Code.DeadlineExceeded, undefined, 'other'],
  ])('%s -> %s', (_name, code, status, reason) => {
    const upstream = status === undefined ? {} : { upstreamStatus: Number(status) };
    expect(retryReasonOf(gateway(code, status))).toEqual({ reason, ...upstream });
  });

  it('has no reason for a failure that is not a transient provider one', () => {
    expect(retryReasonOf(gateway(Code.Unauthenticated, '401'))).toBeUndefined();
    expect(retryReasonOf(new Error('db down'))).toBeUndefined();
  });

  it('waits 5, 10, 20, 40 and 60 s after attempts 1 to 5', () => {
    const waits = [1, 2, 3, 4, 5].map((attempt) => retryDelayMs(attempt));
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 60_000]);
  });
});

/** The `status` of each task_alive ping the harness pool recorded, in order (undefined: none). */
const statuses = (h: { queries: { sql: string; params: unknown[] }[] }) =>
  liveness.alive(h).map((q) => (JSON.parse(String(q.params[0])) as { status?: unknown }).status);

const overloaded = () =>
  new ConnectError('overloaded', Code.Unavailable, { 'x-magnet-upstream-status': '529' });

/** A harness whose attempts share one checkpoint, as Temporal's retries of one activity do. */
function attempts(
  responses: Parameters<typeof harness>[0],
  attempt: { n: number },
  extra: HarnessExtra = {},
) {
  const details = { value: undefined as unknown };
  return harness(responses, [allow('ok')], undefined, {
    checkpoint: (key) => memoryCheckpoint(key, { details }),
    attempt: () => attempt.n,
    ...extra,
  });
}

describe('runAgentStep retry status on task_alive', () => {
  it('sends no status on attempt 1 of a step that succeeds', async () => {
    const h = attempts([textRes('done')], { n: 1 });
    expect((await h.acts.runAgentStep(base)).kind).toBe('replied');
    expect(statuses(h).every((s) => s === undefined)).toBe(true);
  });

  it('ends a failed attempt with a retry notice carrying the wait before the next one', async () => {
    const h = attempts([overloaded()], { n: 1 });
    await expect(h.acts.runAgentStep(base)).rejects.toMatchObject({ nonRetryable: false });
    const sent = statuses(h);
    expect(sent.slice(0, -1).every((s) => s === undefined)).toBe(true);
    expect(sent.at(-1)).toEqual({
      kind: 'retrying',
      ...{ attempt: 2, maxAttempts: STEP_MAX_ATTEMPTS, delayMs: 5_000 },
      ...{ reason: 'server_error', upstreamStatus: 529 },
    });
  });

  it('pings attempt N of 6 with the reason of the failure before it', async () => {
    const attempt = { n: 1 };
    const h = attempts([overloaded(), overloaded(), textRes('done')], attempt);
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    attempt.n = 2;
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    const before = statuses(h).length;
    attempt.n = 3;
    expect((await h.acts.runAgentStep(base)).kind).toBe('replied');
    expect(statuses(h)[before]).toEqual({
      ...{ kind: 'retrying', attempt: 3, maxAttempts: STEP_MAX_ATTEMPTS },
      ...{ reason: 'server_error', upstreamStatus: 529 },
    });
    expect(statuses(h)[before - 1]).toMatchObject({ attempt: 3, delayMs: 10_000 });
  });

  it('reports an attempt that ended without a notice (timed out) as stalled', async () => {
    const attempt = { n: 1 };
    const h = attempts([overloaded(), textRes('done')], attempt);
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    attempt.n = 3;
    const before = statuses(h).length;
    expect((await h.acts.runAgentStep(base)).kind).toBe('replied');
    expect(statuses(h)[before]).toEqual({
      ...{ kind: 'retrying', attempt: 3, maxAttempts: STEP_MAX_ATTEMPTS, reason: 'stalled' },
    });
  });

  it('sends nothing extra on the capped last attempt', async () => {
    const h = attempts([overloaded()], { n: STEP_MAX_ATTEMPTS });
    await expect(h.acts.runAgentStep(base)).rejects.toMatchObject({ nonRetryable: true });
    expect(
      statuses(h)
        .slice(1)
        .every((s) => s === undefined),
    ).toBe(true);
  });

  it('sends no retry status for a retried failure that is not a provider one', async () => {
    const attempt = { n: 1 };
    const h = attempts([new Error('db down'), textRes('done')], attempt);
    await expect(h.acts.runAgentStep(base)).rejects.toThrow('db down');
    attempt.n = 2;
    expect((await h.acts.runAgentStep(base)).kind).toBe('replied');
    expect(statuses(h).every((s) => s === undefined)).toBe(true);
  });
});

describe('runAgentStep slow model call status on task_alive', () => {
  const { SECOND_MS } = liveness;
  liveness.useFakeClock();

  it('pings a slow status with the wait so far once a model call passes 60 s', async () => {
    const { h, run } = liveness.startSlowStep(130 * SECOND_MS);
    await vi.advanceTimersByTimeAsync(SLOW_MODEL_CALL_MS);
    expect(statuses(h).every((s) => s === undefined)).toBe(true);
    await vi.advanceTimersByTimeAsync(70 * SECOND_MS);
    expect((await run).kind).toBe('replied');
    expect(statuses(h).filter((s) => s !== undefined)).toEqual([
      { kind: 'slow', waitingMs: 80 * SECOND_MS },
      { kind: 'slow', waitingMs: 100 * SECOND_MS },
      { kind: 'slow', waitingMs: 120 * SECOND_MS },
    ]);
  });

  it('drops the retry status once a model call of the retried attempt answers', async () => {
    const attempt = { n: 1 };
    const slowTools = liveness.slowGuard(50 * SECOND_MS);
    const h = attempts([overloaded(), useRes('echo'), textRes('done')], attempt, slowTools);
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    attempt.n = 2;
    const before = statuses(h).length;
    const run = h.acts.runAgentStep(base);
    await vi.advanceTimersByTimeAsync(60 * SECOND_MS);
    expect((await run).kind).toBe('replied');
    const [first, ...later] = statuses(h).slice(before);
    expect(first).toMatchObject({ kind: 'retrying', attempt: 2 });
    expect(later.length).toBeGreaterThan(0);
    expect(later.every((s) => s === undefined)).toBe(true);
  });
});
