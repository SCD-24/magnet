import { ActivityFailure, ApplicationFailure, TimeoutFailure } from '@temporalio/workflow';
import { MODEL_GATEWAY_CODE_DETAIL, WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import {
  failureReason,
  MAX_FAILURE_MESSAGE_LENGTH,
  NO_WORKER_ERROR,
  WORKER_SCHEDULE_TO_START_SECONDS,
} from './failure-reason.js';

function activityFailure(cause: Error): ActivityFailure {
  return new ActivityFailure(
    'Activity task failed',
    'runAgentStep',
    '1',
    'NON_RETRYABLE_FAILURE',
    'worker',
    cause,
  );
}

/** A model gateway failure as agent-worker throws it, after Temporal wraps it. */
function gatewayFailure(code: string, type: string = WORKER_FAILURE_TYPES.modelGateway) {
  return activityFailure(
    ApplicationFailure.create({
      message: `[${code.toLowerCase()}] model provider unavailable`,
      type,
      details: [{ [MODEL_GATEWAY_CODE_DETAIL]: code }],
    }),
  );
}

describe('failureReason', () => {
  it('names the missing worker when a step timed out waiting to be picked up', () => {
    const timeout = new TimeoutFailure(undefined, undefined, 'SCHEDULE_TO_START');
    expect(failureReason(activityFailure(timeout))).toEqual({
      code: 'no_worker',
      message: NO_WORKER_ERROR,
    });
    expect(NO_WORKER_ERROR).toContain(`${String(WORKER_SCHEDULE_TO_START_SECONDS)} seconds`);
  });

  it('keeps the message of other timeouts and failures as unknown', () => {
    const startToClose = new TimeoutFailure(undefined, undefined, 'START_TO_CLOSE');
    expect(failureReason(activityFailure(startToClose))).toEqual({
      code: 'unknown',
      message: 'Activity task failed',
    });
    expect(failureReason(ApplicationFailure.nonRetryable('approval_expired'))).toEqual({
      code: 'unknown',
      message: 'approval_expired',
    });
  });

  it('records the activity error cause instead of the Temporal wrapper', () => {
    const cause = ApplicationFailure.nonRetryable(
      'Guard is not configured',
      WORKER_FAILURE_TYPES.guardNotConfigured,
    );
    expect(failureReason(activityFailure(cause))).toEqual({
      code: 'unknown',
      message: 'Guard is not configured',
    });
  });

  it('maps a missing or unusable model connection to auth', () => {
    const notConnected = ApplicationFailure.nonRetryable(
      'provider_not_connected',
      WORKER_FAILURE_TYPES.modelProviderNotConnected,
    );
    expect(failureReason(activityFailure(notConnected)).code).toBe('auth');
    expect(failureReason(notConnected).code).toBe('auth');
  });

  it('maps a model output limit to output_limit and keeps the cause message', () => {
    const outputLimit = ApplicationFailure.nonRetryable(
      'model reached its output limit before replying',
      WORKER_FAILURE_TYPES.modelOutputLimit,
    );
    expect(failureReason(activityFailure(outputLimit))).toEqual({
      code: 'output_limit',
      message: 'model reached its output limit before replying',
    });
  });

  it('maps a gateway Unauthenticated to auth', () => {
    expect(failureReason(gatewayFailure('Unauthenticated')).code).toBe('auth');
  });

  it.each(['Unavailable', 'ResourceExhausted', 'DeadlineExceeded'])(
    'maps a gateway %s to provider',
    (code) => {
      const failure = failureReason(gatewayFailure(code));
      expect(failure.code).toBe('provider');
      expect(failure.message).toBe(`[${code.toLowerCase()}] model provider unavailable`);
    },
  );

  it.each(['PermissionDenied', 'InvalidArgument', 'Internal', 'Unknown'])(
    'maps a gateway %s to unknown',
    (code) => {
      expect(failureReason(gatewayFailure(code)).code).toBe('unknown');
    },
  );

  it('still classifies a gateway failure rewrapped after a tool ran', () => {
    const rewrapped = gatewayFailure('Unavailable', 'ToolStepFailedAfterExecution');
    expect(failureReason(rewrapped).code).toBe('provider');
  });

  it('ignores details that carry no gateway code', () => {
    const odd = ApplicationFailure.create({
      message: 'x',
      details: [null, 'Unavailable', { a: 1 }],
    });
    expect(failureReason(activityFailure(odd)).code).toBe('unknown');
  });

  it('cuts an overlong cause message to the cap with a trailing ellipsis', () => {
    const long = 'a'.repeat(1500);
    const { message } = failureReason(activityFailure(new Error(long)));
    expect(message).toHaveLength(MAX_FAILURE_MESSAGE_LENGTH);
    expect(message.endsWith('…')).toBe(true);
    expect(message.startsWith('aaaa')).toBe(true);
  });

  it('returns a message of exactly the cap unchanged', () => {
    const exact = 'b'.repeat(MAX_FAILURE_MESSAGE_LENGTH);
    expect(failureReason(activityFailure(new Error(exact))).message).toBe(exact);
  });

  it('stringifies a non-error throw', () => {
    expect(failureReason('nope')).toEqual({ code: 'unknown', message: 'nope' });
  });

  it('keeps the step under the 60 second working-state budget', () => {
    expect(WORKER_SCHEDULE_TO_START_SECONDS).toBeLessThan(60);
  });
});
