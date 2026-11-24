import { Code, ConnectError } from '@connectrpc/connect';
import { STEP_MAX_ATTEMPTS, STEP_OTHER_FAILURE_MAX_ATTEMPTS } from '@magnet/runtime-contracts';
import { ApplicationFailure, CancelledFailure } from '@temporalio/activity';
import { describe, expect, it } from 'vitest';
import { StepAbandoned } from './cancellation.js';
import { gatewayFailure } from './gateway-failure.js';
import { allow, base, harness, textRes } from './step-harness.js';
import { memoryCheckpoint, memoryResultStore } from './checkpoint.js';
import { activityAttempt, capStepRetry, isTransientProviderFailure } from './step-retry.js';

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
